#!/usr/bin/env python3
"""Local stdio MCP for one Atlas workspace. No sockets or third-party packages."""
import hashlib
import json
import re
import sys
import uuid
import fcntl
from pathlib import Path
import bridge
import library_mcp

ROOT=(Path(sys.argv[1]) if len(sys.argv)>1 else bridge.HERE/'workspace').expanduser().resolve()
TEXT={'type':'string'}
def spec(name,description,props=None,required=()):
    return {'name':name,'description':description,'inputSchema':{'type':'object','properties':props or {},'required':list(required),'additionalProperties':False}}
TOOLS=library_mcp.specs(spec)+[
    spec('read_board_screen','Read HTML and SHA of a screen on the explicitly linked board.',{k:TEXT for k in ('board_id','screen_id')},['board_id','screen_id']),
    spec('create_screen_variant','Create an independent variant next to the source on the linked board. Optional html supplies the revised design.',{k:TEXT for k in ('board_id','screen_id','expected_sha256','html')},['board_id','screen_id','expected_sha256']),
    spec('edit_screen_variant','Update only a variant on the linked board using its current hash.',{k:TEXT for k in ('board_id','screen_id','expected_sha256','html')},['board_id','screen_id','expected_sha256','html']),
    spec('mark_comment_ready','Mark an open comment on the linked board as ready for human review. Use board_id, note_id and revision from get_review_context. Supply variant_id to select the exact proposed screen and expected_sha256 from read_board_screen.',{k:TEXT for k in ('board_id','note_id','revision','variant_id','expected_sha256','summary')},['board_id','note_id','revision']),
    spec('get_review_context','Read the explicitly linked Atlas board and its element comments, even after the app closes. Optional board_id must match the linked board. File editing tools operate only on the configured workspace.',{'board_id':TEXT}),
    spec('get_browser_url','Get the local URLs of the Atlas library, examples and the local workspace. Starts the installed Mac app in the background if necessary.'),
    spec('list_screens','List screen IDs, files, titles, flows and sections.'),
    spec('read_screen','Read a snapshot and its sha256 for an update.',{'id':TEXT},['id']),
    spec('put_screen','Create a snapshot or replace its HTML. Updating requires the sha256 from read_screen. Optional title, flow, section and url update its metadata.',{k:TEXT for k in ('id','html','title','flow','section','url','expected_sha256')},['id','html']),
    spec('graph','Return directed transitions from data-proto-goto and any validation errors.'),
    spec('get_view','Read the last selection, camera, prototype, theme and positions saved by the connected browser.'),
    spec('show_screen','Ask the connected board to focus or play a screen, or fit all screens.',{'id':TEXT,'mode':{'type':'string','enum':['focus','play','fit']}},['mode']),
    spec('export_html','Write a portable HTML next to the board in exports/.',{'name':TEXT},['name'])
]
def sha(text):return hashlib.sha256(text.encode()).hexdigest()
def tool(name,args):
    spec_=next((t for t in TOOLS if t['name']==name),None)
    if not spec_:raise ValueError('Unknown tool')
    schema=spec_['inputSchema']
    if not isinstance(args,dict) or not set(schema['required'])<=set(args) or set(args)-set(schema['properties']) or any(k!="screens" and not isinstance(v,str) for k,v in args.items()):raise ValueError('Invalid tool arguments')
    if str(args.get("board_id","")).startswith("shared-"):raise ValueError("Используйте доступ на срок задания.")
    if name.startswith('library_'):return library_mcp.call(ROOT,name,args)
    actions={'read_board_screen':'read','create_screen_variant':'create','edit_screen_variant':'edit'}
    if name in ('get_review_context','mark_comment_ready') or name in actions:
        import os, sqlite3
        from macOS import reviews
        state=Path(os.environ.get('ATLAS_STATE_DIR',Path.home()/'Library/Application Support/AtlasCanvas'))
        database=state/'library.sqlite3'
        if name!='get_review_context' and not database.is_file():raise ValueError('Нет выбранного холста.')
        if not database.is_file():return {'selected':None,'board_id':args.get('board_id'),'comments':[]}
        db=sqlite3.connect(database.resolve().as_uri()+('?mode=rw' if name!='get_review_context' else '?mode=ro'),uri=True)
        try:
            if name!='get_review_context':
                with db:
                    db.execute('BEGIN IMMEDIATE')
                    bound=db.execute('SELECT board,body FROM review_selection WHERE slot=1').fetchone()
                    if not bound or bound[0]!=args['board_id']:raise ValueError('Выбран другой холст.')
                    if name in actions:
                        from macOS import variants
                        path=json.loads(bound[1])['path']
                        if name!='read_board_screen':
                            from macOS import backups
                            backups.before_ai(db,ROOT.parent,args['board_id'])
                        if name=='edit_screen_variant':
                            from macOS import projects
                            old=projects.current(db,ROOT.parent,args['board_id'],path)
                            projects.save_version(db,args['board_id'],'Перед правкой · '+args['screen_id'],'backup',old,author='MCP')
                        return variants.run(db,ROOT.parent,args['board_id'],path,{**args,'action':actions[name]})
                    from macOS import projects
                    return projects.submit(db,ROOT.parent,json.loads(bound[1])['path'],args)
            if not db.execute("SELECT 1 FROM sqlite_master WHERE name='review_selection'").fetchone():
                return {'selected':None,'board_id':args.get('board_id'),'comments':[]}
            db.execute('BEGIN')
            result=reviews.context(db)
            if args.get('board_id') and args['board_id']!=result['board_id']:raise ValueError('Этот холст не подключён к MCP.')
            if result.get('selected') and result['comments']:
                from macOS import projects
                projects.annotate(db,ROOT.parent,result,result['selected']['path'])
            return result
        except sqlite3.Error as err:raise ValueError('Не удалось прочитать комментарии Атласа.') from err
        finally:db.close()
    if name=='get_browser_url':
        from desktop_link import browser_url
        return browser_url()
    with (ROOT/'.atlas.lock').open('a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX if name in ('put_screen','show_screen','export_html') else fcntl.LOCK_SH)
        m=bridge.read(ROOT/'screens.json')
        if isinstance(m,list):m={'screens':m}
        rows=bridge.screens(ROOT,m)
        sid=args.get('id');s=next((x for x in rows if x['id']==sid),None)
        if name=='list_screens':return [{k:v for k,v in x.items() if k!='targets'} for x in rows]
        if name=='graph':return {'edges':[{'from':x['id'],'to':t} for x in rows for t in x['targets']],'errors':bridge.issues(ROOT,m,rows)}
        if name=='get_view':
            path=ROOT/'canvas-view.json'
            return bridge.read(path) if path.exists() else {'status':'no_view_saved'}
        if name=='read_screen':
            if not s:raise ValueError('Unknown screen')
            html=bridge.safe(ROOT,s['file']).read_text(encoding='utf-8-sig')
            return {'screen':s,'html':html,'sha256':sha(html)}
        if name=='show_screen':
            mode=args['mode']
            if mode not in ('fit','focus','play') or (mode!='fit' and not s):raise ValueError('Invalid destination')
            command={'action':mode,'id':sid,'nonce':str(uuid.uuid4())}
            bridge.dump(ROOT/'canvas-command.json',command)
            return {'queued':command}
        if name=='export_html':
            stem=args['name']
            if not re.fullmatch(r'[\w .-]{1,100}',stem) or stem in ('.','..'):raise ValueError('Invalid file name')
            errors=bridge.issues(ROOT,m,rows)
            if errors:raise ValueError(str(errors))
            destination=ROOT.parent/'exports'/(stem+'.html')
            bridge.pack(bridge.bundle(ROOT,m,rows),destination)
            return {'path':str(destination)}
        if not sid or not re.fullmatch(r'[\w.-]+',sid) or sid in ('.','..'):raise ValueError('Invalid screen ID')
        html=args['html']
        if not html.strip():raise ValueError('Empty HTML')
        rel=s['file'] if s else 'screens/'+sid+'.html'
        path=bridge.safe(ROOT,rel)
        if s:
            if args.get('expected_sha256')!=sha(path.read_text(encoding='utf-8-sig')):raise ValueError('Source changed or expected_sha256 missing. Read the screen again.')
        elif path.exists() or 'expected_sha256' in args:raise ValueError('File exists or target changed.')
        entry=next((x for x in m['screens'] if x['file']==rel),None)
        if entry is None:
            entry={k:v for k,v in (s or {}).items() if k!='targets'}
            entry.update(id=sid,file=rel);m['screens'].append(entry)
        for k in ('title','flow','section','url'):
            if k in args:entry[k]=args[k]
        bridge.atomic(path,html);bridge.dump(ROOT/'screens.json',m)
        return {'id':sid,'file':rel,'sha256':sha(html)}
def report_failure(name,exc):
    import os
    from macOS.atlas_debug import DebugLog
    state=Path(os.environ.get('ATLAS_STATE_DIR',Path.home()/'Library/Application Support/AtlasCanvas'))
    DebugLog(state).record('mcp',name,exc=exc)


def respond(msg):
    method=msg.get('method');rid=msg.get('id')
    if rid is None:return
    if method=='initialize':
        requested=msg.get('params',{}).get('protocolVersion')
        version=requested if requested in ('2024-11-05','2025-03-26','2025-06-18','2025-11-25') else '2025-11-25'
        result={'protocolVersion':version,'capabilities':{'tools':{}},'serverInfo':{'name':'atlas','version':'1.1'}}
    elif method=='tools/list':result={'tools':TOOLS}
    elif method=='ping':result={}
    elif method=='tools/call':
        try:
            p=msg['params'];value=tool(p['name'],p.get('arguments',{}))
            result={'content':[{'type':'text','text':json.dumps(value,ensure_ascii=False)}]}
        except (ValueError,OSError,KeyError,TypeError) as err:
            params=msg.get('params')
            report_failure(params.get('name') if isinstance(params,dict) else 'tool',err)
            result={'isError':True,'content':[{'type':'text','text':str(err)}]}
    else:return {'jsonrpc':'2.0','id':rid,'error':{'code':-32601,'message':'Method not found'}}
    return {'jsonrpc':'2.0','id':rid,'result':result}
if __name__=='__main__':
    for line in sys.stdin:
        try:
            response=respond(json.loads(line))
            if response:print(json.dumps(response,ensure_ascii=False),flush=True)
        except (ValueError,TypeError,AttributeError) as exc:
            report_failure('request',exc)
            print(json.dumps({'jsonrpc':'2.0','id':None,'error':{'code':-32700,'message':'Invalid JSON-RPC request'}}),flush=True)
