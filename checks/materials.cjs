const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs/promises');
const {client,configuredLibrary}=require('./clients.cjs');
const pw=require('./browser.cjs')[process.env.ATLAS_ENGINE||'webkit'];

async function run(){
  const root=await fs.mkdtemp(path.join(process.env.ATLAS_CHECK_DIR,'materials-'));
  const server=await client(root);
  const browser=await pw.launch({executablePath:process.env.ATLAS_EXECUTABLE||undefined});
  try{
    await configuredLibrary(server.origin);
    for(const workspace of [false,true]){
      const page=await browser.newPage({locale:'ru-RU',viewport:{width:1152,height:740}});
      page.setDefaultTimeout(7500);
      const errors=[];
      page.on('pageerror',error=>errors.push(error.message));
      if(workspace)await page.goto(server.origin+'/index.html?workspace=1');
      else{
        await page.goto(server.origin+'/library.html');
        await page.getByRole('link',{name:'Открыть Личная доска',exact:true}).click();
      }
      await page.locator('#atlasBar').waitFor();
      const name=workspace?'Письмо.txt':'Исследование.md';
      const source=text=>({name,mimeType:'text/plain',buffer:Buffer.from(text)});
      const original='Альфа <script>alert(1)</script>\n\n'+('строка\n'.repeat(150));
      await page.locator('#files').setInputFiles(source(original));
      const card=page.locator('.card').filter({hasText:name});
      await card.waitFor();
      const id=await card.getAttribute('data-id');
      const read=async()=>{
        await page.locator('#atlasBar').waitFor();
        await card.locator('.handle').click({button:'right'});
        await page.getByRole('menuitem',{name:'Читать материал'}).click();
      };
      const dialog=page.locator('#materialView');
      await read();
      assert.equal(await dialog.locator('article').textContent(),original);
      assert.equal(await dialog.locator('script').count(),0);
      await page.keyboard.press('Escape');
      const text='Новая версия <img src=x>\n&';
      await page.locator('#files').setInputFiles(source(text));
      await dialog.getByText('Есть новая версия').waitFor();
      assert.deepEqual(await dialog.locator('article').allTextContents(),[original,text]);
      await page.screenshot({animations:'disabled',path:path.join(process.env.ATLAS_SHOTS,'compare.png')});
      await dialog.getByRole('button',{name:'Оставить текущую'}).click();
      await page.reload();await read();
      assert.equal(await dialog.locator('article').textContent(),original);
      const chooser=page.waitForEvent('filechooser');
      await dialog.getByRole('button',{name:'Проверить источник'}).click();
      await (await chooser).setFiles(source(text));
      await dialog.getByRole('button',{name:'Обновить копию'}).click();
      await dialog.waitFor({state:'hidden'});
      await page.reload();await read();
      assert.equal(await card.getAttribute('data-id'),id);
      assert.equal(await dialog.locator('article').textContent(),text);
      if(workspace){
        const full=path.join(root,'web/workspace/incoming',id+'.html');
        const prior=await fs.readFile(full,'utf8');
        assert.ok(!prior.includes('<img src=x>'));
        const bad={id,text:'stale',sha256:'0'.repeat(64)};
        await assert.rejects(server.api('workspace/import',{material:bad}));
        await assert.rejects(server.api('workspace/import',{material:{...bad,id:'../'+id}}));
        assert.equal(await fs.readFile(full,'utf8'),prior);
      }
      assert.deepEqual(errors,[]);
      await page.close();
    }
    console.log('PASS saved UTF-8 material, inert text, compare, decline, refresh, preserved id, stale update and path rejection');
  }finally{await browser.close();await server.stop();}
}
run().catch(error=>{console.error(error);process.exitCode=1;});
