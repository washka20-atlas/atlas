"""Exercise a signed Atlas bundle against a disposable library on loopback."""
import argparse
from contextlib import closing, contextmanager
import http.client
import hashlib
import json
import os
from pathlib import Path
import platform
import plistlib
import re
import selectors
import shutil
import socket
import subprocess
import sys
import tempfile
import uuid


ROOT = Path(__file__).resolve().parents[1]
ICONS = ("atlas-light.png", "atlas-dark.png")
BANNERS = ("ridge-light.png", "ridge.png")


def require(ok, message):
    if not ok:
        raise RuntimeError(message)


def build_probe(scratch, assets, launch=None):
    # Reuse the production window and its script handlers, without launching a second host.
    source = (ROOT / "macOS/main.swift").read_text().rstrip()
    entry = "AtlasApp.launch()"
    require(source.endswith(entry), "Atlas entry point changed. Review the smoke harness.")
    main = scratch / "main.swift"
    main.write_text(source[:-len(entry)] + (launch or """
let probeApp = NSApplication.shared
probeApp.setActivationPolicy(.accessory)
probeApp.finishLaunching()
let probeOwner = AtlasApp()
extension AtlasApp {
    @MainActor func verifyCanvasWindows(_ server:URL) {
        origin=server
        libraryStarted=true
        let manager=managerForProfile()!
        if Bundle.main.url(forResource:"atlas.canvas",withExtension:"atlasplugin") != nil {
            openWindow(URL(string:"/index.html?library&item=test-task",relativeTo:server)?.absoluteURL)
            openWindow(server.appendingPathComponent("examples/live.html"))
            verifyCanvas(windows,manager)
        }
        if Bundle.main.url(forResource:"atlas.library",withExtension:"atlasplugin") != nil {
            openWindow(URL(string:"/index.html?library#section=home",relativeTo:server)?.absoluteURL)
            verifyLibrary(windows.last!,manager)
        }
        for controller in windows {controller.close()}
    }
    func verifyRestart() {
        func until(_ ready: () -> Bool) {
            let deadline = ProcessInfo.processInfo.systemUptime + 15
            while !ready() {
                precondition(ProcessInfo.processInfo.systemUptime < deadline, "Restart timeout")
                RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.02))
            }
        }
        setLibrary(true)
        until { self.origin != nil }
        let first = service!
        setLibrary(false)
        setLibrary(true)
        precondition(service === first && lifetime == nil)
        until { self.origin != nil }
        precondition(!first.isRunning && service !== first && service?.isRunning == true)
        openWindow(URL(string:"/index.html?workspace=1",relativeTo:origin!)?.absoluteURL)
        let pair = windows
        precondition(pair.count == 2)
        if Bundle.main.url(forResource:"atlas.canvas",withExtension:"atlasplugin") != nil &&
           Bundle.main.url(forResource:"atlas.library",withExtension:"atlasplugin") != nil {
            until { pair[0].isLibrary && pair[1].hasCanvas }
            let previous = service!, address=origin!
            MainActor.assumeIsolated {
                verifyServiceWindows(pair, managerForProfile()!) {
                    self.service === previous && previous.isRunning && self.windows.count==2 &&
                      self.windows[0]===pair[0] && self.windows[1]===pair[1] && self.origin==address
                }
            }
        }
        setLibrary(false)
        until { self.service == nil }
        print("PASS rapid restart waits for prior host exit")
    }
}
if CommandLine.arguments[1] == "--restart" {
    probeOwner.verifyRestart()
} else {
    if Bundle.main.url(forResource:"atlas.library",withExtension:"atlasplugin") != nil {
        let probeWindow = AtlasWindow(owner: probeOwner)
        MainActor.assumeIsolated { verifyIcons(probeWindow, start: probeWindow.start) }
    }
    MainActor.assumeIsolated {probeOwner.verifyCanvasWindows(URL(string:CommandLine.arguments[1])!)}
}
"""))
    bundle = scratch / f"AtlasSmoke-{uuid.uuid4().hex}.app"
    binary = bundle / "Contents/MacOS/AtlasSmoke"
    binary.parent.mkdir(parents=True)
    for folder in ('Resources','Frameworks'):
        shutil.copytree(assets.parents[1]/folder, bundle/'Contents'/folder, symlinks=True)
    for service in (('atlas-core',) if launch else ('atlas-core','atlas-host')):
        shutil.copy2(assets.parents[1]/'MacOS'/service, binary.parent/service)
    installed = plistlib.loads((assets.parents[1] / "Info.plist").read_bytes())
    frameworks = assets.parents[1] / "Frameworks"
    info = {"CFBundleIdentifier": "local.atlas.smoke." + uuid.uuid4().hex,
            "CFBundleShortVersionString": installed["CFBundleShortVersionString"],
            "CFBundleVersion": installed["CFBundleVersion"],
            "CFBundleExecutable": binary.name, "CFBundlePackageType": "APPL",
            "LSUIElement": True, "NSAppTransportSecurity": {"NSAllowsLocalNetworking": True}}
    (bundle / "Contents/Info.plist").write_bytes(plistlib.dumps(info))
    subprocess.run(["xcrun", "--sdk", "macosx", "swiftc", "-swift-version", "5",
                    "-target", platform.machine() + "-apple-macos14.0",
                    "-module-cache-path", os.environ.get("CLANG_MODULE_CACHE_PATH", scratch / "modules"),
                    "-F", frameworks, "-framework", "Sparkle", "-Xlinker", "-rpath", "-Xlinker", frameworks,
                    main, ROOT / "macOS/Updates.swift", ROOT / "macOS/Recovery.swift", ROOT / "macOS/Components.swift",
                    ROOT / "macOS/Plugins.swift", ROOT / "macOS/PluginManager.swift", ROOT / "macOS/PluginBridge.swift",
                    ROOT / "macOS/Artifacts.swift", ROOT / "macOS/PluginUpdates.swift", ROOT / "macOS/WorkspacePlugins.swift",
                    *([] if launch else [Path(__file__).with_suffix(".swift")]), "-o", binary],
                   check=True, timeout=150)
    subprocess.run(["codesign", "--sign", "-", "--timestamp=none", bundle], check=True, timeout=30)
    return binary


@contextmanager
def host(contents, scratch, env, legacy=None):
    state = Path(env['ATLAS_STATE_DIR'])
    launch = [sys.executable, "-B", legacy / "macOS/host.py"] if legacy else [
        contents / "MacOS/atlas-core", state / "library.sqlite3", "legacy-host"]
    args = [*launch, "--root", legacy or contents / "Resources/ROOT","--state", state, "--port", "0"]
    with subprocess.Popen(args, cwd=scratch, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as child:
        try:
            with selectors.DefaultSelector() as selector:
                selector.register(child.stdout, selectors.EVENT_READ)
                require(selector.select(30), "Timed out waiting for atlas-host")
                raw = os.read(child.stdout.fileno(), 512).decode().strip()
            require(re.fullmatch(r"http://127\.0\.0\.1:[0-9]{1,5}", raw), "Invalid host address")
            require(json.loads((state / "address.json").read_text())["origin"] == raw, "Wrong test library")
            yield raw
        finally:
            child.stdin.close()
            try:
                child.wait(timeout=10)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()
                raise RuntimeError("atlas-host ignored the closed input pipe") from None
        require(child.returncode == 0, "atlas-host did not exit cleanly")
    with socket.socket() as sock:
        sock.settimeout(1)
        require(sock.connect_ex(("127.0.0.1", int(raw.rsplit(":", 1)[1]))) != 0, "Listener still open")


def request(origin, path, body=None):
    with closing(http.client.HTTPConnection(origin[7:], timeout=8)) as conn:
        conn.request("GET" if body is None else "POST", path,
                     None if body is None else json.dumps(body),
                     {"X-Atlas-Client": "1", "Content-Type": "application/json", "Origin": origin})
        response = conn.getresponse()
        require(response.status == 200, f"{path} returned {response.status}")
        return response.read()


def upgrade(contents, scratch, env):
    # Exercise the actual pre-collaboration writer, with only the public sample files.
    legacy = scratch / 'ArtifactCanvas'
    legacy.mkdir()
    baseline = 'd3d7df654f100941f7c9562b95daa5150b92fcd4'
    archive = subprocess.check_output(['git','archive','--format=tar',baseline,'macOS','examples','workspace',
        'catalog.py','bridge.py','index.html','library.html','library.css','library.js'],cwd=ROOT)
    subprocess.run(['tar','-x','-C',legacy],input=archive,check=True)
    state=scratch/'Library/Application Support/AtlasCanvas'
    env=dict(env,HOME=str(scratch),CFFIXED_USER_HOME=str(scratch),ATLAS_STATE_DIR=str(state))
    board='previous-version'
    target='/index.html?item='+board
    title='Previous project'
    html='<title>Invoice</title><button id="submit">Save</button>'
    pkg=dict(schema=1,key=board,name=title,files={'a.html':html},
             screens=[dict(id='a',file='a.html',title='Invoice')])
    item=dict(id=board,kind='board',title=title,count=1,time=1234,package=pkg)
    project=dict(board_id=board,path=target)
    with host(contents,scratch,env,legacy) as old:
        request(old,'/api/items?id='+board,dict(rev=0,value=item))
        request(old,'/api/layouts?id=atlas-interface-appearance',{'theme':'dark'})
        request(old,'/api/notes?id=%5B%22previous-version%22%2C%22a%22%5D',
                dict(rev=0,value=dict(writer='existing',seq=1,text='Original note')))
        request(old,'/api/review',dict(action='comment',id=board,path=target,title=title,screen_id='a',
            file='a.html',selector='#submit',label='Save',screen_title='Invoice',x=.5,y=.7,
            text='Rename this button',sha256=hashlib.sha256(html.encode()).hexdigest()))
        saved=json.loads(request(old,'/api/project',dict(project,action='save',title='First round')))
        expected=json.loads(request(old,'/api/project',dict(project,action='export')))
    original = {f:f.read_bytes() for f in legacy.rglob('*') if f.is_file()}
    with host(contents,scratch,env) as new:
        require(json.loads(request(new,'/api/items?id='+board))['value']==item,'Legacy board changed')
        require(json.loads(request(new,'/api/layouts?id=atlas-interface-appearance'))['value']['theme']=='dark',
                'Appearance not retained')
        actual=json.loads(request(new,'/api/project',dict(project,action='export')))
        require(expected==actual,'Legacy project, version, note or comment changed')
        require(saved['id'] in [v['id'] for v in actual['versions']],'Missing original version')
        require(b'atlasCollab' in request(new,'/ui/team.js'),'Stale application resources')
        require(not (state/'Local').exists(),'Existing workspace was not detected')
    require(original=={f:f.read_bytes() for f in legacy.rglob('*') if f.is_file()},'Legacy workspace was rewritten')
    print('PASS upgrade from the original application with a temporary home and intact project history')


def upgrade_collaboration(contents, scratch, env, version, commit):
    """Round-trip the actual SQLite writers before and after version authors were added."""
    previous = scratch / ('previous-'+version)
    previous.mkdir()
    raw = subprocess.check_output(['git','archive','--format=tar',commit],cwd=ROOT)
    subprocess.run(['tar','-x','-C',previous], input=raw,check=True)
    env = dict(env, ATLAS_STATE_DIR=str(scratch/('profile-'+version)))
    board='upgrade-03'
    route='/index.html?item='+board
    project=dict(board_id=board,path=route)
    pkg=dict(schema=1,key=board,name='Checkout',files={'a.html':'<button>Pay</button>'},
             screens=[dict(id='a',file='a.html',title='Order')])
    with host(contents,scratch,env,previous) as old:
        request(old,'/api/items?id='+board,dict(rev=0,value=dict(id=board,kind='board',title='Checkout',
                count=1,time=1234,package=pkg)))
        saved=json.loads(request(old,'/api/project',dict(project,action='save',title='Before upgrade')))
        author=json.loads(request(old,'/api/project',dict(project,action='list')))[0].get('author','')
        require(bool(author)==(version!='0.3.0'),'Unexpected original version author')
        anchor=json.loads(request(old,'/api/team',dict(action='anchor',board=board,anchor={'id':'a'})))
        root=json.loads(request(old,'/api/team',dict(action='message',board=board,text='Total?',
            anchor=dict(anchor,point={'x':.4,'y':.2}))))['id']
        request(old,'/api/team',dict(action='message',board=board,thread=root,text='Include tax'))
    with host(contents,scratch,env) as new:
        copies=json.loads(request(new,'/api/backups'))
        require(not copies['enabled'] and not copies['copies'],'Upgrade enabled backups without consent')
        old_version=json.loads(request(new,'/api/project',dict(project,action='list')))[0]
        require(old_version['id']==saved['id'] and old_version['author']==author,'Lost or misattributed pre-upgrade version')
        discussion=json.loads(request(new,'/api/team',dict(action='thread',board=board,id=root)))
        require(discussion['replies'][0]['text']=='Include tax','Existing discussion lost')
        request(new,'/api/project',dict(project,action='save',title='After upgrade'))
        archive=json.loads(request(new,'/api/backups',dict(action='run')))['copies'][0]
        clone=json.loads(request(new,'/api/backups',dict(action='restore',id=archive['id'])))
        require(clone['id']!=board,'Backup restore replaced an existing project')
    with host(contents,scratch,env,previous) as old:
        require(json.loads(request(old,'/api/items?id='+board))['value']['package']==pkg,'Old host cannot reopen the board')
        request(old,'/api/project',dict(project,action='save',title='Older client'))
    with host(contents,scratch,env) as new:
        require(len(json.loads(request(new,'/api/project',dict(project,action='list'))))==3,'Version round-trip failed')
        copied=json.loads(request(new,'/api/team',dict(action='thread',board=clone['id'],id=root)))
        require(copied['replies'][0]['text']=='Include tax','Restored thread lost on restart')
    if version=='0.4.9':
        restored=scratch/'restored-0.4.9'
        tool=[contents/'MacOS/atlas-host','recover-profile',env['ATLAS_STATE_DIR'],restored]
        subprocess.run(tool,env=env,check=True,timeout=15)
        with host(contents,scratch,dict(env,ATLAS_STATE_DIR=str(restored)),previous) as old:
            versions=json.loads(request(old,'/api/project',dict(project,action='list')))
            require(len(versions)==1 and versions[0]['id']==saved['id'] and versions[0]['author']==author,
                    'Recovery did not return the paired pre-upgrade library')
            original=json.loads(request(old,'/api/team',dict(action='thread',board=board,id=root)))
            require(original['replies'][0]['text']=='Include tax','Recovery lost the reply')
        require(subprocess.run(tool,env=env,capture_output=True,timeout=15).returncode!=0,'Replaced an existing library')
        print('PASS 0.4.9 opens a separate recovery copy without replacing newer data')
    print(f'PASS {version} → packaged host → {version} → packaged host, with versions, pin, reply and restored backup')


def smoke(app, dock, check_upgrade):
    contents = app / "Contents"
    assets = contents / "Resources/ROOT"
    info = plistlib.loads((contents / "Info.plist").read_bytes())
    manifest = json.loads((assets.parent / "ReleaseNotes.json").read_bytes())
    require(info['CFBundleVersion'] == str(manifest['build']) and info['CFBundleShortVersionString'] == manifest['version'],
            'Release notes and app versions differ')
    feed = 'https://github.com/washka20-atlas/atlas/releases/latest/download/atlas-' + platform.machine() + '.xml'
    require(info['SUFeedURL'] == feed and info['SUPublicEDKey'] and all(info[k] for k in (
        'SURequireSignedFeed','SURequireFeedBundleIdentifier','SUVerifyUpdateBeforeExtraction')),
        'Missing update verification settings')
    require((contents/'Frameworks/Sparkle.framework/Sparkle').is_file(), 'Updater missing')
    verify = ["codesign", "--verify", "--deep", "--strict", app]
    subprocess.run(verify, check=True, timeout=30)
    with tempfile.TemporaryDirectory(prefix="atlas-smoke-") as tmp:
        scratch = Path(tmp).resolve()
        home, state = scratch / "home", scratch / "state"
        home.mkdir()
        env = {"ATLAS_TESTING": "1", "ATLAS_STATE_DIR": str(state),
               "ATLAS_RELAY_BINARY": str(contents / "MacOS/atlas-sync"),
               "ATLAS_INTERNET_BINARY": str(contents / "MacOS/atlas-internet"),
               "HOME": str(home), "CFFIXED_USER_HOME": str(home), "TMPDIR": str(scratch) + "/",
               "PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "LANG": "en_US.UTF-8"}
        if check_upgrade:
            isolated = scratch / "upgrade"
            isolated.mkdir()
            upgrade(contents, isolated, env)
            upgrade_collaboration(contents, isolated, env, '0.3.0', 'd1a30c9804d8dfbe53dfc0eac627904c5a3e3d21')
            upgrade_collaboration(contents, isolated, env, '0.4.0', 'd9c97ed38de245bffbdb6358a8431fd235ba29e7')
            upgrade_collaboration(contents, isolated, env, '0.4.1', '2d2f05c05edcf0b5b8a7a36178a1f5da004b6db0')
            upgrade_collaboration(contents, isolated, env, '0.4.2', 'eb5be5d210b79865f04f7bdd6ef3237468ad3eca')
            upgrade_collaboration(contents, isolated, env, '0.4.3', '8842a93dbd333cd6ccf49867ca662aaefcf49dac')
            upgrade_collaboration(contents, isolated, env, '0.4.4', '64521b83251ce4932636f1ff301d894d0decfaa8')
            upgrade_collaboration(contents, isolated, env, '0.4.5', '2c708dec9a4094189fd7fc8707f4744ed34a3da2')
            upgrade_collaboration(contents, isolated, env, '0.4.6', 'cf04189b9eb1df3f9f09b133c9c50c6a7657488d')
            upgrade_collaboration(contents, isolated, env, '0.4.7', 'c9bf05e8b2c2da7cbf9f64288356718013375597')
            upgrade_collaboration(contents, isolated, env, '0.4.8', '38d1237d5d8d5e68358a2ca4c75432ba0cad9843')
            upgrade_collaboration(contents, isolated, env, '0.4.9', '1842f7c141ec269763614b80ec81be3fce8ceb05')
        probe = build_probe(scratch, assets) if dock else None
        with host(contents, scratch, env) as origin:
            library = request(origin, "/index.html?library")
            viewer = request(origin, "/index.html?item=test-task")
            has_library=(contents/'Resources/atlas.library.atlasplugin').is_file()
            require((b'id="runtime"' in library)==has_library, 'Unexpected Library status')
            require(b'/ui/library-host.js' in library, 'Missing Library bridge')
            if has_library:
                require(b"atlasAppearance" in library, "Missing theme control")
            else:
                require(b'id="file"' in library and b'id="open"' in library, 'Missing Library recovery actions')
            has_canvas=(contents/'Resources/atlas.canvas.atlasplugin').is_file()
            require((b'/ui/canvas-host.js' in viewer)==has_canvas, 'Unexpected Canvas status')
            if not has_canvas:
                require(b'Canvas' in viewer and b'id="runtime"' not in viewer, 'Canvas must stay unavailable')
            for page, files in ((library, ("setup.js","setup-lesson.js","setup-art.js","setup.css","library-feed.js","library-host.js","navigation.js","model-picker.js")),
                                (viewer, ("workspace.js","workspace.css","tasks.js","tasks.css","chat.js","navigation.js","model-picker.js",
                                          "activity.js","live.js","live.css","mentions.js","preferences.js","preferences.css"))):
                if page is viewer and not has_canvas:continue
                if page is library and not has_library:continue
                for name in files:
                    route = "/ui/" + name
                    require(route.encode() in page and request(origin,route) == (ROOT/"ui"/name).read_bytes(),
                            "Incomplete desktop UI: " + name)
            for name in ("hub.css","hub.js","team.js","onest.ttf","updates.css","updates.js"):
                require(request(origin, "/ui/"+name) == (ROOT/"ui"/name).read_bytes(), "Outdated asset: " + name)
            require((assets/"examples/live.html").read_bytes() == (ROOT/"examples/live.html").read_bytes(),
                    "Packaged example differs from source")
            require(json.loads(request(origin, "/api/intro")) == {"rev":0,"value":None}, "Expected fresh setup")
            copies=json.loads(request(origin, "/api/backups"))
            require(not copies['enabled'] and not copies['copies'], "Fresh profile should have no automatic copies")
            progress = {"version":1,"done":False,"page":"learn","goal":"solo","lesson":{"scene":"mark","note":"Resume here"}}
            request(origin,"/api/intro",{"rev":0,"value":progress})
            require(json.loads(request(origin,"/api/intro"))["value"] == progress, "Lesson state missing")
            print("PASS packaged setup, isolated lesson state, views, English example and embedded font")
            dashboard = json.loads(request(origin, "/api/team", {"action": "dashboard"}))
            require(dashboard["rooms"] == [] and dashboard["jobs"] == [], "Expected an empty test profile")
            for pair in (ICONS, BANNERS):
                images = []
                for name in pair:
                    data = request(origin, "/ui/" + name)
                    require(data.startswith(b"\x89PNG\r\n\x1a\n") and data == (assets / "ui" / name).read_bytes(),
                            "Invalid packaged resource: " + name)
                    images.append(data)
                require(images[0] != images[1], "Identical light and dark resources")
            post = lambda action, **args: json.loads(request(origin, "/api/team", {"action": action, **args}))
            # The packaged CLI and MCP share a task grant but never the full library.
            board = "test-task"
            package = dict(schema=1, key=board, name="Sample", files={"a.html":"<p>Preview</p>"},
                           screens=[dict(id="a",file="a.html",title="Review")])
            request(origin, "/api/items?id="+board, dict(rev=0,value=dict(
                id=board, title="Sample", kind="board", count=1, time=1, package=package)))
            index = json.loads(request(origin, "/api/items?view=index"))
            require(len(index) == 1 and index[0]["id"] == board and "files" not in index[0]["preview"],
                    "Expected the project index without documents")
            cover = json.loads(request(origin, "/api/items?view=preview&id="+board+"&screen=a"))
            require(cover["files"] == package["files"], "Missing packaged project preview")
            core = [contents / "MacOS/atlas-core", state / "library.sqlite3"]
            document = json.loads(subprocess.check_output([*core, "list"], env=env, timeout=12))
            require(document["id"] == board and document["screens"] == [{"index":0,"id":"a","title":"Review"}],
                    "Unexpected personal screen index")
            screen = [*core, "screen", board, str(document["revision"])]
            require(subprocess.check_output([*screen, "a"], env=env, timeout=12) == b"<p>Preview</p>",
                    "Native recovery returned the wrong resource")
            denied = subprocess.run([*screen, "a.html"], env=env, capture_output=True, timeout=12)
            require(denied.returncode != 0 and not denied.stdout, "File path bypassed screen lookup")
            stale = subprocess.run([*core, "screen", board, "0", "a"], env=env, capture_output=True, timeout=12)
            require(stale.returncode != 0 and not stale.stdout, "Stale revision returned HTML")
            post("repo_save",board=board,root="",paths=[],cli=True,mcp=True)
            task = post("tool_issue",board=board,anchor={"id":"a"},channel="cli",text="Inspect preview")
            tool = task["launcher"]
            require(len(tool)==2 and Path(tool[0]).resolve()==(contents / "MacOS/atlas-host").resolve()
                    and tool[1]=="tools","Unexpected task executable")
            grant = dict(env,ATLAS_TASK_TOKEN=task["token"])
            def invoke(args, data=b''):
                return subprocess.run([*tool,*args],input=data,env=grant,cwd=scratch,
                                      capture_output=True,check=True,timeout=12).stdout
            require(json.loads(invoke(["context"]))["screens"][0]["id"]=="a","CLI context unavailable")
            invoke(["claim"])
            invoke(["complete"],b"Review ready")
            init = dict(jsonrpc="2.0",method="initialize",id=1,params={"protocolVersion":"2025-11-25",
                        "capabilities":{},"clientInfo":{"name":"AtlasSmoke","version":"1"}})
            answer = json.loads(invoke(["mcp"],(json.dumps(init)+"\n").encode()))
            require(answer["result"]["serverInfo"]["name"]=="atlas-team-tools","MCP initialization failed")
            network = post("settings")["internet"]
            require(network["available"] and not network["enabled"], "Invalid initial networking state")
            post("internet_start", host=True, consent=True)
            require(post("settings")["internet"].get("test_port"), "Missing isolated internet helper")
            post("internet_stop")
            require(not post("settings")["internet"]["running"], "Networking helper did not stop")
            if probe:
                try:
                    subprocess.run([probe, origin], env=env, cwd=scratch, check=True, timeout=90)
                    restart = subprocess.check_output([probe, '--restart'],
                        env=dict(env,ATLAS_STATE_DIR=str(scratch/'restart')),cwd=scratch,timeout=100)
                    require(b"PASS rapid restart" in restart, "Rapid restart failed")
                    print(restart.decode().strip())
                finally:
                    registry = Path('/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister')
                    if registry.is_file():
                        subprocess.run([registry,'-u',probe.parents[2]],timeout=10,check=False)
        require(subprocess.check_output([*screen, "a"], env=env, timeout=12) == b"<p>Preview</p>",
                "Rust recovery failed after the last WAL writer closed")
        def write(name, args, op):
            payload = dict(name=name, args=args, operation_id=op, workspace=str(scratch / 'workspace'))
            return subprocess.run([*core, "legacy-write"], input=json.dumps(payload).encode(),
                                  env=env, capture_output=True, timeout=15)
        change = dict(board_id=board, revision=str(document["revision"])+".0", title="Renamed")
        first = write("library_rename", change, "rename-1")
        require(first.returncode == 0 and "result" in json.loads(first.stdout), "Headless rename failed")
        second = write("library_rename", change, "rename-1")
        require(second.returncode == 0 and json.loads(first.stdout)==json.loads(second.stdout), "Retry was not idempotent")
        denied = write("library_rename", dict(change,board_id="shared-"+'1'*32), "rename-2")
        require(denied.returncode != 0 and not denied.stdout, "Shared write through personal adapter")
        print("PASS trusted writer, idempotent retry and denial without a running window")
        print("PASS read-only core, revision check, denied file path and offline screen recovery")
        for filename in ("library.sqlite3", "library-data.js", "Local/workspace/screens.json"):
            require((state / filename).is_file(), "Missing isolated file: " + filename)
        for directory in ("ArtifactCanvas", "Library/Application Support/AtlasCanvas"):
            require(not (home / directory).exists(), "Host used a default profile")
        require(not (assets / "library-data.js").exists(), "Host modified packaged assets")
    subprocess.run(verify, check=True, timeout=30)
    print("PASS signed bundle, isolated library, loopback resources, clean shutdown")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("app", type=Path)
    parser.add_argument("--dock", action="store_true", help="Run the native icon probe in a Mac GUI session")
    parser.add_argument("--upgrade",action="store_true",help="Verify upgrades from the original public Git revision")
    options = parser.parse_args()
    smoke(options.app.resolve(strict=True), options.dock, options.upgrade)
