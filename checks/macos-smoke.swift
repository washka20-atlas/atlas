import AppKit
import WebKit

private func failProbe(_ message: String) -> Never {
    FileHandle.standardError.write(Data(("FAIL: " + message + "\n").utf8))
    exit(1)
}

private func waitFor(_ description: @autoclosure () -> String, _ ready: () -> Bool) {
    let deadline = ProcessInfo.processInfo.systemUptime + 10
    while !ready() {
        if ProcessInfo.processInfo.systemUptime >= deadline { failProbe(description()) }
        RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.025))
    }
}

private func pixels(_ image: NSImage?) -> Data? {
    guard let source = image?.cgImage(forProposedRect: nil, context: nil, hints: nil),
          let space = CGColorSpace(name: CGColorSpace.sRGB),
          let bitmap = CGContext(data: nil, width: 64, height: 64, bitsPerComponent: 8, bytesPerRow: 256,
                                 space: space,
                                 bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
    bitmap.draw(source, in: CGRect(x: 0, y: 0, width: 64, height: 64))
    guard let data = bitmap.data else { return nil }
    return Data(bytes: data, count: bitmap.bytesPerRow * bitmap.height)
}

private func distance(_ left: Data, _ right: Data) -> Double {
    let total = zip(left, right).reduce(0) { $0 + abs(Int($1.0) - Int($1.1)) }
    return Double(total) / Double(left.count)
}

private func iconData(_ name: String) -> Data {
    guard let url = Bundle.main.resourceURL?.appendingPathComponent("ROOT/ui/atlas-\(name).png"),
          let data = pixels(NSImage(contentsOf: url)) else { failProbe("Unreadable \(name) icon") }
    return data
}

@MainActor
func verifyIcons(_ controller: NSWindowController, start: (URL, URL?) -> Void) {
    guard ProcessInfo.processInfo.environment["ATLAS_TESTING"] == "1",
          let address = CommandLine.arguments.last, let server = URL(string: address),
          server.scheme == "http", server.host == "127.0.0.1", server.port != nil,
          let page = URL(string: "/index.html?library", relativeTo: server)?.absoluteURL else {
        failProbe("An isolated loopback server is required")
    }

    guard let view = controller.window?.contentView?.subviews.compactMap({ $0 as? WKWebView }).first,
          !view.configuration.websiteDataStore.isPersistent else { failProbe("Expected private WebKit storage") }
    let lightIcon = iconData("light")
    let darkIcon = iconData("dark")
    let separation = distance(lightIcon, darkIcon)
    guard separation > 0 else { failProbe("Duplicate icon pixels") }

    start(server, page)
    waitFor("Library did not open") { view.url == page && !view.isLoading }

    func chooseTheme(_ mode: String, dark: Bool) {
        let change = """
        let select;
        while (!(select=document.querySelector('.libappearance select[data-atlas-appearance]'))?.onchange)
            await new Promise(resolve=>setTimeout(resolve,30));
        select.value = mode;
        select.dispatchEvent(new Event('change', {bubbles: true}));
        return select.value;
        """
        var changed = false
        view.callAsyncJavaScript(change, arguments: ["mode": mode], in: nil, in: .page) { result in
            switch result {
            case .success(let value): changed = value as? String == mode
            case .failure(let error): failProbe(error.localizedDescription)
            }
        }
        let appearance: NSAppearance.Name? = mode == "system" ? nil : (dark ? .darkAqua : .aqua)
        let expected = dark ? darkIcon : lightIcon
        waitFor("WebKit failed to select \(mode)") { changed }
        waitFor("Wrong native appearance \(String(describing: controller.window?.appearance)) after \(mode)") {
            controller.window?.appearance?.name == appearance
        }
        // AppKit converts the PNG to a Retina snapshot in the display's color space.
        var error = Double.infinity
        waitFor("Wrong native icon after \(mode): pixel error \(error), theme separation \(separation)") {
            guard let actual = pixels(NSApp.applicationIconImage) else { return false }
            error = distance(actual, expected)
            return error < min(5, separation / 4)
        }
        print("PASS \(mode) → \(dark ? "dark" : "light"), mean pixel error \(error)")
    }

    for dark in [true, false] {
        NSApp.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
        chooseTheme(dark ? "dark" : "light", dark: dark)
        chooseTheme(dark ? "light" : "dark", dark: !dark)
        chooseTheme("system", dark: dark)
    }
    guard view.allowsBackForwardNavigationGestures else { failProbe("Library history gestures disabled") }
    for (mode, menu) in [("ru","Файл"), ("en","File"), ("ru","Файл")] {
        var changed = false
        view.callAsyncJavaScript("window.atlasLanguage.set(mode); return document.documentElement.lang;",
                                 arguments: ["mode": mode], in: nil, in: .page) { result in
            if case .success(let value) = result { changed = value as? String == mode }
        }
        waitFor("Language or native menu did not change") {
            changed && NSApp.mainMenu?.items.contains(where: { $0.submenu?.title == menu }) == true
        }
    }
    let resume = """
    let practice;
    while (!(practice = document.querySelector('#atlasSetup[open] #intro-note')))
        await new Promise(done=>setTimeout(done,30));
    if (practice.value !== 'Resume here') throw Error('Lesson not restored');
    return true;
    """
    var resumed = false
    view.callAsyncJavaScript(resume, arguments: [:], in: nil, in: .page) { result in
        switch result {
        case .success(let value): resumed = value as? Bool == true
        case .failure(let error): failProbe(String(describing:error))
        }
    }
    waitFor("Native WebKit failed to resume the lesson") { resumed }
    print("PASS native WebKit resumed a saved lesson at the pin editor")
    let sample = server.appendingPathComponent("examples/live.html")
    start(server, sample)
    waitFor("Sample canvas did not open") { view.url == sample && !view.isLoading }
    if Bundle.main.url(forResource:"atlas.canvas",withExtension:"atlasplugin") == nil {
        controller.window?.close()
        return
    }
    guard !view.allowsBackForwardNavigationGestures else { failProbe("Browser history consumes horizontal pan") }
    // WebKit throttles rendering in hidden windows. Verify native input handling here.
    // checks/gestures.cjs covers the rendered transforms and frame timings in both engines.
    // Synthetic JS properties such as scale belong to the world that created the Event.
    var gesturesReady=false
    view.callAsyncJavaScript("""
    document.addEventListener('simulate-pinch',()=>{
        const stage=document.getElementById('stage'),rect=stage.getBoundingClientRect();
        for(const [type,scale] of [['gesturestart',1],['gesturechange',1.25],['gestureend',1.25]]){
            const event=new Event(type,{bubbles:true,cancelable:true});
            Object.assign(event,{scale,clientX:rect.left+220,clientY:rect.top+170});
            stage.dispatchEvent(event);
        }
    },{once:true});
    return true;
    """,arguments:[:],in:nil,in:.defaultClient){ result in gesturesReady=(try? result.get() as? Bool)==true }
    waitFor("Could not prepare gesture in plugin world"){gesturesReady}
    let verify = """
    const stage = document.querySelector('#stage'), world = document.querySelector('#world');
    const matrix = () => new DOMMatrix([camera.k,0,0,camera.k,camera.x,camera.y]);
    while (!world.querySelector('.card .shield') || document.documentElement.classList.contains('atlas-loading') || document.documentElement.dataset.canvasPlugin!=='ready')
        await new Promise(done=>setTimeout(done,30));
    const state = await new Promise(resolve=>{
      window.addEventListener('atlas-update', e=>resolve(e.detail), {once:true});
      window.webkit.messageHandlers.atlasUpdates.postMessage('state');
    });
    if(!state.version || !state.notes || state.available || state.automatic) throw Error('Invalid offline update state');
    window.dispatchEvent(new Event('atlas-update-open'));
    const changes=document.querySelector('#atlasUpdateDialog[open]');
    if(!changes?.textContent.includes(state.version)) throw Error('Release notes unavailable');
    changes.close();
    const tabs = ['chat', 'jobs', 'canvas'];
    for (const key of tabs) {
        document.querySelector('#mode-' + key).click();
        if (document.body.dataset.mode !== key) throw Error('Could not switch to ' + key);
    }
    const place = stage.getBoundingClientRect();
    const before = matrix(), pos = {clientX: place.left+220, clientY: place.top+170, bubbles:true, cancelable:true};
    const move = new WheelEvent('wheel', {...pos,deltaX:47,deltaY:-26});
    world.querySelector('.card .shield').dispatchEvent(move);
    const after = matrix();
    if(!move.defaultPrevented || Math.abs(after.e-before.e+47)>.02 || Math.abs(after.f-before.f-26)>.02 || after.a!==before.a) throw Error('Pan changed scale or direction');
    document.dispatchEvent(new Event('simulate-pinch'));
    const zoomed=matrix();
    if(Math.abs(zoomed.a/after.a-1.25)>.001 || Math.abs((220-after.e)/after.a-(220-zoomed.e)/zoomed.a)>.05 ||
       Math.abs((170-after.f)/after.d-(170-zoomed.f)/zoomed.d)>.05) throw Error('Pinch moved the anchor');
    return true;
    """
    var verified = false
    view.callAsyncJavaScript(verify, arguments: [:], in: nil, in: .page) { result in
        switch result {
        case .success(let value): verified = value as? Bool == true
        case .failure(let error): failProbe(String(describing:error))
        }
    }
    waitFor("Native WebKit gesture check timed out") { verified }
    print("PASS native menu languages, offline release notes, canvas history guard, WebKit pan and anchored pinch")
    controller.window?.close()
}

@MainActor
private func check(_ view:WKWebView,_ script:String, line:Int = #line) {
    var result:Bool?
    view.callAsyncJavaScript(script,arguments:[:],in:nil,in:.page) { value in
        switch value {
        case .success(let answer):result=answer as? Bool
        case .failure(let error):failProbe("Line \(line): \(error.localizedDescription) \((error as NSError).userInfo["WKJavaScriptExceptionMessage"] ?? "")")
        }
    }
    waitFor("Plugin did not respond at line \(line)"){result != nil}
    if result != true {failProbe("Plugin rejected the check at line \(line)")}
}
@MainActor
private func pluginSwitch(_ view:NSView,_ id:String)->NSSwitch? {
    if let control=view as? NSSwitch,control.identifier?.rawValue==id{return control}
    for child in view.subviews {if let found=pluginSwitch(child,id){return found}}
    return nil
}

@MainActor
func switchPlugin(_ manager:PluginManager,_ id:String,_ enable:Bool) {
    let root=manager.window!.contentView!
    waitFor("Plugin switch missing: "+id){ pluginSwitch(root,id)?.isEnabled == true }
    let control=pluginSwitch(root,id)!
    precondition(control.state == (enable ? .off : .on))
    control.state=enable ? .on : .off
    precondition(NSApp.sendAction(control.action!,to:control.target,from:control))
    waitFor("Plugin change not applied: "+id){
        guard let next=pluginSwitch(root,id) else{return false}
        return next !== control && next.isEnabled && next.state == (enable ? .on : .off)
    }
}

@MainActor
func verifyServiceWindows(_ pair:[AtlasWindow],_ manager:PluginManager,_ sameHost:() -> Bool) {
    let views=pair.compactMap{$0.window?.contentView?.subviews.compactMap{$0 as? WKWebView}.first}
    precondition(views.count == 2)
    manager.show(from:pair[0].window)
    for view in views {
        check(view,"""
        while (!(document.documentElement.dataset.canvasPlugin==='ready'||document.documentElement.dataset.libraryPlugin==='ready'))
          await new Promise(resolve=>setTimeout(resolve,30));
        window.probeDocument=document;
        window.probeRoot=document.getElementById('libquery')||document.getElementById('world');
        return !!window.probeRoot
        """)
    }
    let urls=views.map{$0.url}
    let frames=pair.map{$0.window!.frame}
    let plugins=["canvas","library","assistants","backups","diagnostics","team","tools","lessons","notifications","discussions"]
    for i in 0..<20 {
        let name=plugins[i%plugins.count]
        for enabled in [false,true] {
            switchPlugin(manager,"atlas."+name,enabled)
            precondition(sameHost() && views.map{$0.url}==urls && pair.map{$0.window!.frame}==frames)
            for (index,view) in views.enumerated() {
                let shouldPause = !enabled && name == (index==0 ? "library":"canvas")
                let expected = ["library","canvas"].contains(name) ? "true" : "window.atlasServices['\(name)']===\(enabled)"
                check(view,"""
                return window.probeDocument===document && window.probeRoot.isConnected &&
                  window.atlasPagePaused===\(shouldPause) && \(expected)
                """)
            }
        }
    }
    let root=manager.window!.contentView!
    func all(_ node:NSView)->[NSView] { [node]+node.subviews.flatMap(all) }
    func quickSwitches(_ enabled:Bool) {
        let ids=["atlas.notifications","atlas.diagnostics","atlas.tools"]
        for id in ids {
            let item=pluginSwitch(root,id)!
            precondition(item.isEnabled)
            item.state=enabled ? .on : .off
            precondition(NSApp.sendAction(item.action!,to:item.target,from:item))
        }
        waitFor("Queued switches did not finish"){!manager.busy}
        precondition(ids.allSatisfy{pluginSwitch(root,$0)?.state==(enabled ? .on : .off)})
        for view in views {
            check(view,"return window.probeDocument===document && ['notifications','diagnostics','tools'].every(id=>window.atlasServices[id]===\(enabled))")
        }
    }
    quickSwitches(false)
    quickSwitches(true)
    let apply=manager.applyPlugins
    var retries=0
    manager.applyPlugins = { changed in
        retries+=1
        if retries==1 { throw URLError(.timedOut) }
        try await apply(changed)
    }
    switchPlugin(manager,"atlas.discussions",false)
    waitFor("Failed handoff did not recover"){retries==2 && !manager.busy}
    for view in views {check(view,"return window.probeDocument===document && !window.atlasServices.discussions")}
    manager.applyPlugins=apply
    switchPlugin(manager,"atlas.discussions",true)
    print("PASS missed handoff reconciles both windows without replaying the toggle")
    guard let list=pluginSwitch(root,"atlas.team")?.enclosingScrollView,let document=list.documentView else {failProbe("No plugin list")}
    root.layoutSubtreeIfNeeded()
    let end=list.contentView.constrainBoundsRect(NSRect(origin:NSPoint(x:0,y:document.bounds.height),size:list.contentView.bounds.size))
    list.contentView.scroll(to:end.origin)
    list.reflectScrolledClipView(list.contentView)
    let scrollY=list.contentView.bounds.origin.y
    guard scrollY>0 else {failProbe("Plugin list cannot scroll: \(document.frame) \(document.bounds) clip \(list.contentView.bounds) end \(end)")}
    switchPlugin(manager,"atlas.team",false)
    guard abs(list.contentView.bounds.origin.y-scrollY)<3 else {failProbe("Scroll jumped: \(scrollY) -> \(list.contentView.bounds.origin.y)")}
    switchPlugin(manager,"atlas.team",true)
    let search=all(root).compactMap{$0 as? NSSearchField}.first!
    search.stringValue="atlas.canvas"
    manager.controlTextDidChange(Notification(name:NSControl.textDidChangeNotification,object:search))
    switchPlugin(manager,"atlas.canvas",false)
    precondition(search.stringValue=="atlas.canvas" && pluginSwitch(root,"atlas.team")==nil)
    switchPlugin(manager,"atlas.canvas",true)
    search.stringValue=""
    manager.controlTextDidChange(Notification(name:NSControl.textDidChangeNotification,object:search))
    check(views[0],"""
    document.querySelector('#libnew').click();
    window.savedName=document.querySelector('#libdialog input');
    window.savedName.value='Draft retained through presets';
    return true
    """)
    func confirm(_ titles:[String], action:()->Void) {
        var count=0
        let timer=Timer(timeInterval:0.06,repeats:true){ timer in
            MainActor.assumeIsolated {
                count+=1
                guard count<100 else {failProbe("Confirmation did not open")}
                if let panel=NSApp.modalWindow?.contentView {
                    guard let target=all(panel).compactMap({$0 as? NSButton}).first(where:{titles.contains($0.title)}) else {
                        failProbe("Unexpected confirmation")
                    }
                    timer.invalidate()
                    target.performClick(nil)
                }
            }
        }
        RunLoop.current.add(timer,forMode:.modalPanel)
        action()
        waitFor("Preset did not finish"){ !timer.isValid && !manager.busy }
    }
    let off=all(root).compactMap{$0 as? NSButton}.first{["Выключить всё…","Disable all…"].contains($0.title)}!
    let preset=all(root).compactMap{$0 as? NSPopUpButton}.first{["Наборы…","Presets…"].contains($0.itemTitles.first ?? "")}!
    confirm(["Отмена","Cancel"]) { off.performClick(nil) }
    precondition(pluginSwitch(root,"atlas.canvas")?.state == .on)
    confirm(["Выключить","Disable"]) { off.performClick(nil) }
    for view in views {check(view,"return window.probeDocument===document && window.atlasPagePaused && document.getElementById('atlasPaused').open")}
    precondition(sameHost())
    confirm(["Применить","Apply"]) {
        preset.selectItem(at:2)
        precondition(NSApp.sendAction(preset.action!,to:preset.target,from:preset))
    }
    check(views[0],"return !window.atlasPagePaused && savedName.isConnected && savedName.value==='Draft retained through presets'")
    check(views[1],"return window.atlasPagePaused")
    confirm(["Подключить","Enable"]) {
        preset.selectItem(at:3)
        precondition(NSApp.sendAction(preset.action!,to:preset.target,from:preset))
    }
    for view in views {check(view,"return window.probeDocument===document && !window.atlasPagePaused && Object.values(window.atlasServices).every(Boolean)")}
    check(views[0],"return document.getElementById('libdialog').open && savedName.isConnected && savedName.value==='Draft retained through presets'")
    precondition(sameHost() && views.map{$0.url}==urls)
    print("PASS quick switches, search, scroll, cancelled disable, all disabled, library only and restored presets")
    manager.close()
    print("PASS 20 native switch cycles, identical host, URLs, windows and WebKit documents")
}

@MainActor
func verifyCanvas(_ windows:[AtlasWindow],_ manager:PluginManager) {
    let views=windows.compactMap{$0.window?.contentView?.subviews.compactMap{$0 as? WKWebView}.first}
    precondition(views.count == 2)
    func ready(_ view:WKWebView) {
        check(view,"""
        while (document.documentElement.dataset.canvasPlugin!=='ready' || !document.querySelector('.card'))
          await new Promise(resolve=>setTimeout(resolve,30));
        if (typeof window.atlasReceive!=='undefined') throw Error('Plugin leaked to page world');
        return document.querySelectorAll('#atlasCanvasPanel #plus').length===1
        """)
    }
    waitFor("Two active boards"){manager.canvasCount()==2 && views.allSatisfy{!$0.isLoading}}
    for view in views {ready(view)}
    check(views[0],"""
    document.querySelector('.card').click();
    const before=camera.k;
    document.getElementById('plus').click();
    if (camera.k<=before) throw Error('No zoom');
    let count=0;
    document.addEventListener('atlas-canvas-visible',()=>count++,{once:true});
    while(document.getAnimations().some(a=>a.id==='atlas-camera'))await new Promise(r=>setTimeout(r,25));
    refreshPreviews();
    return count===1 && activeId==='a'
    """)
    manager.show(from:windows[0].window)
    for view in views {
        check(view,"""
        const screen=records.get(activeId)||model[0];
        runInline(screen);
        window.liveBefore=screen.live;
        window.originalDoc=document;
        window.selectionBefore=JSON.stringify(selectionIds);
        window.cameraBefore=JSON.stringify(camera);
        document.getElementById('versions').showModal();
        document.getElementById('versionName').value='Pending version';
        return window.liveBefore.isConnected
        """)
    }
    check(views[1],"""
    notebooks.set('probe',{draft:'не сохранено',problem:'conflict'});
    try { await window.atlasFlushCanvas(); return false; }
    catch { return notebooks.get('probe').draft==='не сохранено'; }
    finally { notebooks.delete('probe'); }
    """)
    switchPlugin(manager,"atlas.canvas",false)
    waitFor("Canvas still active"){manager.canvasCount()==0}
    for view in views {
        check(view,"""
        return window.originalDoc===document && window.liveBefore.isConnected &&
          document.querySelector('#atlasPaused')?.open && !document.querySelector('#atlasCanvasPanel #plus') &&
          document.documentElement.dataset.canvasPlugin==='stopped'
        """)
    }
    switchPlugin(manager,"atlas.canvas",true)
    waitFor("Canvas not restored"){manager.canvasCount()==2}
    for view in views {
        ready(view)
        check(view,"""
        const matches=window.originalDoc===document && window.liveBefore.isConnected &&
          window.liveBefore===records.get(activeId)?.live && JSON.stringify(selectionIds)===selectionBefore &&
          JSON.stringify(camera)===cameraBefore && !document.querySelector('#atlasPaused') &&
          document.querySelector('#versions').open && document.querySelector('#versionName').value==='Pending version';
        document.querySelector('#versions').close();
        return matches
        """)
    }
    check(views[0],"return activeId==='a'")
    manager.close()
    print("PASS isolated Canvas in two real WKWebViews, zoom, live HTML, version draft, camera and selection")
}

@MainActor
func verifyLibrary(_ window:AtlasWindow,_ manager:PluginManager) {
    let id="atlas.library", boards=manager.canvasCount()
    let view=window.window!.contentView!.subviews.compactMap{$0 as? WKWebView}.first!
    func ready() {
        waitFor("Library navigation"){window.isLibrary && !view.isLoading}
        check(view,"""
        while (document.documentElement.dataset.libraryPlugin!=='ready' || !document.querySelector('#hub-pins')?.childElementCount)
          await new Promise(resolve=>setTimeout(resolve,30));
        return document.querySelectorAll('#atlasLibraryPanel[data-v-app]').length===1
          && !!document.querySelector('#hub-recent') && !window.atlasReceive && !window.atlasBrowserLibrary
          && typeof window.atlasFlushLibrary==='function'
        """)
    }
    ready()
    var tested=false
    Task {
        do {
            struct Package:Decodable {let manifest:PluginInfo.Manifest}
            let url=Bundle.main.url(forResource:id,withExtension:"atlasplugin")!
            let package=try JSONDecoder().decode(Package.self,from:Data(contentsOf:url))
            let code=try await manager.panelCode(library:true)
            try await PluginTrial().check(code,manifest:package.manifest)
            tested=true
        } catch {failProbe(error.localizedDescription)}
    }
    waitFor("Library update trial"){tested}
    let root=manager.window!.contentView!
    let initial=pluginSwitch(root,id)
    manager.show(from:window.window)
    waitFor("Library toggle"){pluginSwitch(root,id) != nil && pluginSwitch(root,id) !== initial}
    check(view,"""
    window.originalDoc=document;
    const search=document.getElementById('libquery');
    search.value='Sample';
    search.dispatchEvent(new Event('input',{bubbles:true}));
    document.getElementById('libnew').click();
    window.originalInput=document.querySelector('#libdialog input');
    window.originalInput.value='Pending name';
    originalInput.setSelectionRange(2,7);
    return document.getElementById('libdialog').open && !(await window.atlasFlushLibrary())
    """)
    switchPlugin(manager,id,false)
    check(view,"""
    if(window.originalDoc!==document || !window.originalInput.isConnected)throw Error('Library document replaced')
    if(!document.querySelector('#atlasPaused')?.open)throw Error('Missing library pause')
    if(document.getElementById('atlasLibraryPanel').childElementCount)throw Error('Library panel still rendering')
    return document.documentElement.dataset.libraryPlugin==='stopped'
    """)
    precondition(manager.libraryEnabled() && manager.canvasCount()==boards)
    guard NSApp.mainMenu?.items.flatMap({$0.submenu?.items ?? []}).contains(where:{$0.action == #selector(AtlasApp.openFile)})==true
    else {failProbe("Missing Open HTML File action")}
    if Bundle.main.url(forResource:"atlas.artifacts",withExtension:"atlasplugin") != nil {
        let file=FileManager.default.temporaryDirectory.appendingPathComponent("Direct.html")
        try! "<p>Open without Library</p>".write(to:file,atomically:true,encoding:.utf8)
        manager.openArtifacts()
        waitFor("Artifact reader unavailable without Library"){manager.artifacts?.sidebar?.isLoading==false}
        manager.artifacts!.importFile(file)
        waitFor("Direct HTML failed"){manager.artifacts?.currentDocument?.entry=="Direct.html" && manager.artifacts?.viewer?.isLoading==false}
        check(manager.artifacts!.viewer!,"return document.body.innerText.includes('Open without Library')")
        manager.artifacts?.close()
    }
    manager.close()
    let disabled=pluginSwitch(root,id)
    check(view,"document.querySelector('#atlasPaused button').click();return true")
    waitFor("Missing manager action"){manager.window?.isVisible==true && pluginSwitch(root,id) !== disabled}
    switchPlugin(manager,id,true)
    check(view,"""
    if (originalDoc!==document || originalInput!==document.querySelector('#libdialog input')) throw Error('replaced window or form');
    if (originalInput.value!=='Pending name' || !document.getElementById('libdialog').open) throw Error('lost draft');
    if (originalInput.selectionStart!==2 || originalInput.selectionEnd!==7) throw Error('selection '+originalInput.selectionStart+'…'+originalInput.selectionEnd);
    if (document.getElementById('libquery').value!=='Sample') throw Error('search lost');
    document.querySelector('#libdialog .cancel').click();
    return await window.atlasFlushLibrary();
    """)
    ready()
    precondition(manager.libraryEnabled() && manager.canvasCount()==boards)
    manager.close()
    print("PASS isolated Library trial, search, unfinished input and caret, direct file access, resume and independent service")
}
