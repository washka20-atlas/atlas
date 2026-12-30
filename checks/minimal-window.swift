// Compiled into a separate test bundle by minimal-window.py, never into Atlas.
extension AtlasApp {
    @MainActor func exercise() {
        let local = CommandLine.arguments[1] == "local"
        let state=profileDirectory()!
        let host=PluginHost(binaries:binaries!,state:state)
        let deadline=Date().addingTimeInterval(local ? 65 : 200)
        func stop(_ message:String)->Never {
            FileHandle.standardError.write(Data(("FAIL: "+message+"\n").utf8))
            exit(1)
        }
        func wait(_ message:String, _ ready:()->Bool) {
            print("Checking",message)
            fflush(stdout)
            while !ready() {
                if Date()>deadline {stop(message)}
                RunLoop.main.run(until:Date(timeIntervalSinceNow:0.025))
            }
        }
        var started=false
        Task { @MainActor in
            await self.startMinimal()
            guard let m=self.plugins,let store=self.components else {stop("no manager")}
            if local {
                Feed.offline=false
                m.downloads.configuration.protocolClasses=[Feed.self]
                m.ensureComponents={ ids in
                    for key in AppComponents.required(ids) {
                        let runtime=URL(fileURLWithPath:CommandLine.arguments[3])
                        let version=Bundle.main.object(forInfoDictionaryKey:"CFBundleShortVersionString") as! String
                        let file="Atlas-"+key+"-"+version+"-macOS-"+AtlasRelease.arch+".tar.gz"
                        let p=Process()
                        p.executableURL=self.binaries!.appendingPathComponent("atlas-core")
                        p.arguments=[state.appendingPathComponent("library.sqlite3").path,"components","install",key,runtime.appendingPathComponent(file).path]
                        try p.run()
                        p.waitUntilExit()
                        guard p.terminationStatus==0 else {stop("failed to install checked archive")}
                    }
                    try await store.inspect()
                }
            }
            started=true
        }
        wait("startup"){started}
        let m=plugins!, window=m.window!
        func views(_ view:NSView)->[NSView] { [view]+view.subviews.flatMap(views) }
        func controls()->[NSControl] { views(window.contentView!).compactMap{$0 as? NSControl}.filter{!$0.isHiddenOrHasHiddenAncestor} }
        func action(_ id:String)->NSButton? { controls().first(where:{$0.identifier?.rawValue==id}) as? NSButton }
        func idle() {wait("manager busy"){!m.busy && !m.checking}}
        wait("no catalog"){ !m.busy && !m.checking && action("atlas.createBoard")?.isEnabled == true }
        precondition(windows.isEmpty && service==nil && !libraryStarted && components!.ready.isEmpty)
        let fm=FileManager.default
        precondition(!fm.fileExists(atPath:state.appendingPathComponent("library.sqlite3").path))
        print("PASS fresh startup without service, board, Python, Vue or running WebKit")
        action("atlas.createBoard")!.performClick(nil)
        idle()
        if windows.isEmpty {
            let notices=views(window.contentView!).compactMap{$0 as? NSTextField}.map{$0.stringValue}.suffix(3)
            stop("board window not created: "+notices.joined(separator:" "))
        }
        wait("no active board"){ self.origin != nil && self.windows.first?.hasCanvas==true }
        precondition(windows.count==1 && components!.ready==["desktop"])
        let canvas=windows.first!
        let view=canvas.window!.contentView!.subviews.compactMap{$0 as? WKWebView}.first!
        func waitForPanel(_ web:WKWebView, _ name:String, _ condition:String) {
            var pending=false, mounted=false
            wait(name) {
                if mounted { return true }
                guard !pending, !web.isLoading else { return false }
                pending=true
                web.evaluateJavaScript(condition) { result, _ in
                    mounted = result as? Bool == true
                    pending=false
                }
                return false
            }
        }
        waitForPanel(view, "downloaded canvas", """
          document.documentElement.dataset.canvasPlugin==='ready' && !!document.querySelector('#atlasCanvasPanel #fit') &&
              new URL(location.href).searchParams.has('item') && !document.getElementById('empty').hidden
        """)
        var verified=false
        Task { @MainActor in
            do {
                let c=try await host.catalog()
                guard c.plugins.count==2, c.plugins.allSatisfy({$0.enabled && $0.installed}),
                      Set(c.plugins.map{$0.manifest.id})==Set(["atlas.library","atlas.canvas"])
                  else {stop("unrequested module enabled")}
                verified=true
            } catch {stop("invalid installed packages")}
        }
        wait("plugins"){verified}
        let previous=service
        launchLibrary()
        wait("no library"){ self.windows.count==2 && self.windows.last?.isLibrary==true }
        let library=windows.last!.window!.contentView!.subviews.compactMap{$0 as? WKWebView}.first!
        // Occluded windows defer painting cards until visible. Verify the saved board by ID too.
        waitForPanel(library, "downloaded library", """
          document.documentElement.dataset.libraryPlugin==='ready' && !!document.querySelector('#libnew') &&
             (document.hidden || !!document.querySelector('.libentry')) && !document.querySelector('.live-layer')
        """)
        guard let id=URLComponents(url:view.url!,resolvingAgainstBaseURL:false)?.queryItems?.first(where:{$0.name=="item"})?.value else {stop("no board id")}
        var saved=false
        library.callAsyncJavaScript("""
            const items=await window.atlasHost.api('items?view=index');
            return items.some(item=>item.id===id && item.kind==='board');
        """, arguments:["id":id],in:nil,in:.page) { result in
            guard (try? result.get()) as? Bool==true else {stop("board missing from library")}
            saved=true
        }
        wait("saved board"){saved}
        precondition(previous === service && service?.isRunning==true)
        print("PASS one click, same Atlas, only Canvas and Library installed, library and canvas mounted")
        for w in windows {w.close()}
        while !windows.isEmpty {
            if Date()>deadline{stop("closing windows")}
            RunLoop.main.run(until:Date(timeIntervalSinceNow:0.025))
        }
        m.show(from:nil)
        idle()
        func confirm(_ titles:[String]) {
            let timer=Timer(timeInterval:0.05,repeats:true){ timer in
                MainActor.assumeIsolated {
                    if Date()>deadline{stop("no confirmation")}
                    if let root=NSApp.modalWindow?.contentView,let b=views(root).compactMap({$0 as? NSButton}).first(where:{titles.contains($0.title)}) {
                        timer.invalidate()
                        b.performClick(nil)
                    }
                }
            }
            RunLoop.current.add(timer, forMode:.modalPanel)
        }
        func removeAll() {
            guard let item=controls().compactMap({$0 as? NSPopUpButton}).flatMap({$0.itemArray}).first(where:{$0.identifier?.rawValue=="atlas.removeAll"}) else {stop("no remove all")}
            confirm(["Удалить все","Remove all"])
            precondition(NSApp.sendAction(item.action!,to:item.target,from:item))
            idle()
            wait("host alive after removal"){ self.service==nil }
            precondition(!libraryStarted && !components!.hasFiles)
        }
        removeAll()
        if local {
            m.show(from:nil)
            idle()
            guard let backup=action("atlas.backups") else {stop("no backup offer")}
            confirm(["Установить и включить","Install and enable"])
            backup.performClick(nil)
            idle()
            wait("background backup service"){self.runtime?.services["backups"]==true}
            precondition(windows.isEmpty && service?.isRunning==true && components!.ready==["desktop"])
            print("PASS background service without a library or canvas window")
            removeAll()
        }
        print("PASS complete removal, host stopped, no installed components or downloaded packages")
        m.close()
    }
}
guard isTesting, ProcessInfo.processInfo.environment["ATLAS_STATE_DIR"]?.hasPrefix("/private/")==true else {exit(2)}
let app=NSApplication.shared
app.setActivationPolicy(.accessory)
app.finishLaunching()
language="ru"
MainActor.assumeIsolated {AtlasApp().exercise()}
