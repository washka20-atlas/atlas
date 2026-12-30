const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { client, configuredLibrary } = require('./clients.cjs');
const playwright = require(process.env.ATLAS_PLAYWRIGHT || 'playwright');
const engine = process.env.ATLAS_ENGINE || 'chromium';
const pages = ['Заявки', 'Доставка'];
const count = 64;

function board() {
  const files = {}, screens = [], id = 'page-render';
  for (const [index, page] of pages.entries()) {
    for (let i = 0; i < count; ++i) {
      const key = (index ? 'delivery' : 'order') + i, file = key + '.html';
      const title = page + ' · ' + (i + 1);
      screens.push({ id: key, file, title, page, width: 840, height: 680 });
      files[file] = '<style>body{margin:0;font:24px system-ui}header{background:' +
        (index ? '#097761' : '#354fa0') + ';padding:48px;color:white}main{padding:40px}' +
        'li{padding:9px;border-bottom:1px solid #ccc}</style>' +
        '<header>Магазин<h1>' + title + '</h1></header><main><label>Адрес<input></label><ol>' +
        Array.from({length: 8}, (_, n) => '<li>Заказ № ' + (1000 + i * 8 + n) + '</li>').join('') + '</ol></main>';
    }
  }
  return { id, title: 'Заказы', kind: 'board', count: screens.length, time: Date.now(),
    package: { schema: 1, key: id, name: 'Заказы', pages, files, screens } };
}

async function run() {
  const temp = await fs.mkdtemp(path.join(process.env.ATLAS_CHECK_DIR || os.tmpdir(), 'atlas-render-'));
  let site, browser;
  try {
    site = await client(temp);
    await configuredLibrary(site.origin);
    await site.team('profile', { name: 'Тест', language: 'ru' });
    const item = board();
    await site.api('items?id=' + item.id, { rev: 0, value: item });
    browser = await playwright[engine].launch({ headless: true, executablePath: process.env.ATLAS_EXECUTABLE });
    const page = await browser.newPage({ locale: 'ru-RU', viewport: { width: 1280, height: 800 } });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    const tab = name => page.locator('#pageList').getByRole('button', { name, exact: true });
    const shot = async name => {
      if (process.env.ATLAS_SHOTS) await page.screenshot({path: path.join(process.env.ATLAS_SHOTS, engine + '-page-' + name + '.png')});
    };
    async function full() {
      try {
        await page.waitForFunction(n => {
          if (pageScreens.length !== n) return false;
          const previews = pageScreens.map(s => s.area.querySelector('canvas.miniature'));
          // Avoid forcing layout while WebKit is still rasterizing the batch.
          return previews.every(Boolean) && previews.every(node => node.getClientRects().length);
        }, count);
      } catch (error) {
        const state = await page.evaluate(() => ({
          page: activePage, zoom: camera.k, hidden: document.hidden, inert: stage.inert,
          pending: previewQueue.size, near: pageScreens.filter(s => s.near).length,
          missing: pageScreens.filter(s => !s.area.querySelector('canvas.miniature')).map(s => s.id)
        }));
        await shot('incomplete');
        throw new Error(JSON.stringify({state, errors}), {cause: error});
      }
    }
    await page.goto(site.origin + '/index.html?item=' + item.id);
    await tab(pages[0]).waitFor();
    await full();
    // Cold start uses Playwright's navigation budget. Keep interactions on the shorter deadline.
    page.setDefaultTimeout(7500);
    await shot('initial');
    const original = await page.locator('.card[data-id="order0"] canvas.miniature').elementHandle();
    for (const [index, name] of [pages[1], pages[0], pages[1]].entries()) {
      await tab(name).evaluate((button, n) => {
        button.addEventListener('click', () => {
          const trace = window.trace = [], start = performance.now();
          function sample() {
            const visible = pageScreens.filter(s => s.area.querySelector('canvas.miniature')).length;
            const hidden = model.filter(s => s.page !== activePage && s.area.querySelector('iframe:not(.live-frame),.miniature')).length;
            trace.push([Math.round(performance.now() - start), visible, hidden]);
            if (visible < n) requestAnimationFrame(sample);
          }
          requestAnimationFrame(sample);
        }, {capture: true, once: true});
      }, count);
      await tab(name).click();
      await shot('click-' + index);
      await full();
      await page.waitForFunction(n => window.trace?.at(-1)?.[1] === n, count);
      const trace = await page.evaluate(() => window.trace);
      console.log(engine, name, 'first / full [ms, visible, stale]', trace[0], trace.at(-1));
      assert.ok(trace.every(([, , stale]) => !stale));
      if (index) assert.equal(trace[0][1], count, 'Готовые миниатюры должны появиться в первом кадре');
      if (index === 1) assert.ok(await original.evaluate(node => node.isConnected));
      assert.equal(await tab(name).getAttribute('aria-current'), 'page');
      assert.equal(await page.locator('#world .card:visible').count(), count);
      const pixels = await page.evaluate(() => model.reduce((sum, s) => {
        const c = s.thumbnail;
        return c instanceof HTMLCanvasElement && !c.isConnected ? sum + c.width * c.height : sum;
      }, 0));
      assert.ok(pixels <= 1024 * 1024, 'Кэш миниатюр не должен превышать 4 МиБ');
      await shot('full-' + index);
    }

    // Zooming in should keep the overview intact until the camera arrives.
    const zoom = await page.evaluate(async () => {
      const start = camera.k;
      pageScreens[0].nav.click();
      const flight = cameraFlight;
      const preview = world.classList.contains('low') && pageScreens.every(s => s.thumbnail?.isConnected);
      const goal = camera.k;
      if (!flight) return { preview, moved: false };
      flight.pause();
      flight.currentTime = 90;
      await new Promise(requestAnimationFrame);
      interruptCamera();
      const stopped = camera.k;
      await new Promise(requestAnimationFrame);
      const moved = stopped > start && stopped < goal && camera.k === stopped && !cameraFlight;
      selectCard('');
      fit(pageScreens, false);
      return { preview, moved };
    });
    assert.deepEqual(zoom, { preview: true, moved: true });
    await full();
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.locator('#pageList').evaluate(async rail => {
      const [a, b] = rail.querySelectorAll('.page-link');
      a.click();
      await new Promise(requestAnimationFrame);
      b.click();
      a.click();
    });
    await full();
    assert.equal(await tab(pages[0]).getAttribute('aria-current'), 'page');
    assert.ok(await original.evaluate(node => node.isConnected));

    const first = page.locator('.card[data-id="order0"]');
    await page.locator('#nav').getByRole('button', { name: 'Заявки · 1', exact: true }).click();
    await first.locator('.run-inline').click();
    const field = first.frameLocator('.live-frame').getByLabel('Адрес');
    await field.fill('Невский проспект');
    const session = await field.elementHandle();
    const view = () => page.locator('#world').evaluate(node => node.style.transform);
    const saved = await view();
    await page.evaluate(() => window.atlasCanvas.previewTarget('order0'));
    await tab(pages[1]).press('Enter');
    await full();
    assert.equal(await page.locator('#world.draft-focus').count(), 0);
    assert.equal(await page.locator('#world iframe:not(.live-frame)').count(), 0);
    assert.equal(await page.evaluate(() => document.getAnimations().some(a => a.id === 'atlas-preview')), false);
    await tab(pages[0]).press('Enter');
    await field.waitFor();
    assert.ok(await tab(pages[0]).evaluate(button => document.activeElement === button));
    assert.equal(await view(), saved);
    assert.ok(await session.evaluate(node => node.isConnected && node.value === 'Невский проспект'));
    await page.locator('#mode-chat').click();
    assert.equal(await page.locator('#world :is(.miniature,iframe:not(.live-frame))').count(), 0);
    await page.locator('#mode-canvas').click();
    await field.waitFor();
    assert.equal(await field.inputValue(), 'Невский проспект');

    // Leave the cold page while its SVG queue is still running.
    await page.locator('#pageList').evaluate(async rail => {
      const [a, b] = rail.querySelectorAll('.page-link');
      b.click();
      await new Promise(requestAnimationFrame);
      a.click();
    });
    await field.waitFor();
    await first.locator('.expand').click();
    await page.locator('#switchScreen').click();
    await page.getByRole('dialog').getByRole('button', {name: /Доставка · 1$/}).click();
    const second = page.locator('.card[data-id="delivery0"]');
    await second.locator('.live-frame').waitFor();
    await page.locator('#exit').click();
    await second.waitFor({state: 'hidden'});
    await field.waitFor();
    assert.equal(await view(), saved);
    await page.locator('#fit').click();
    await page.waitForFunction(() => pageScreens.every(s => s.area.querySelector('canvas.miniature,.live-frame')));
    assert.equal(await page.locator('#world canvas.miniature').count(), count - 1);
    assert.equal(await page.locator('#world iframe:not(.live-frame)').count(), 0);
    assert.ok(await session.evaluate(node => node.isConnected && node.value === 'Невский проспект'));
    assert.deepEqual(errors, []);
    console.log('PASS', engine, 'две страницы по 64 экрана, быстрый возврат, камера, живой ввод и уменьшение движения');
  } finally {
    await browser?.close();
    await site?.stop();
    await fs.rm(temp, { recursive: true, force: true });
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
