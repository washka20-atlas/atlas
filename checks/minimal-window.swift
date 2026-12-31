// Compiled into a separate test bundle by minimal-window.py, never into Atlas.
extension AtlasApp {
    @MainActor func exercise() {
        let local = CommandLine.arguments[1] == "local"
        let state=profileDirectory()!
        let host=PluginHost(binaries:binaries!,state:state)
        let deadline=Date().addingTimeInterval(local ? 105 : 200)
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
                guard c.plugins.filter(\.installed).map(\.manifest.id)==["atlas.canvas"],
                      c.plugins.filter(\.enabled).map(\.manifest.id)==["atlas.canvas"]
                  else {stop("unrequested module enabled")}
                verified=true
            } catch {stop("invalid installed packages")}
        }
        wait("plugins"){verified}
        guard !window.isVisible,let id=URLComponents(url:view.url!,resolvingAgainstBaseURL:false)?
            .queryItems?.first(where:{$0.name=="item"})?.value else {stop("first run left another window or no board")}
        waitForPanel(view,"board remembered","(JSON.parse(localStorage.getItem('atlas-recent-board')||'{}')).id===new URL(location.href).searchParams.get('item')")
        let previous=service
        canvas.window?.performClose(nil)
        wait("closed canvas"){self.windows.isEmpty}
        newWindow()
        wait("resume the same board"){self.windows.count==1 && self.windows.first?.hasCanvas==true}
        let reopened=windows[0]
        let library=reopened.window!.contentView!.subviews.compactMap{$0 as? WKWebView}.first!
        guard URLComponents(url:library.url!,resolvingAgainstBaseURL:false)?.queryItems?.first(where:{$0.name=="item"})?.value==id
          else {stop("opened another board instead of the saved board")}
        print("PASS one click, only Canvas, same board after reopening")
        reopened.home()
        waitForPanel(library,"Library offer in the same window","!!document.querySelector('#open')?.onclick && !document.querySelector('#runtime')")
        var answers=0
        confirm(["Отмена","Cancel"])
        library.evaluateJavaScript("document.getElementById('open').click()")
        wait("cancel Library"){answers==1}
        idle()
        precondition(windows.count==1 && !window.isVisible && runtime?.handlers["library"]==false)
        confirm(["Скачать и открыть","Download and open"])
        library.evaluateJavaScript("document.getElementById('open').click()")
        wait("activate Library"){ self.windows.count==1 && self.windows.first === reopened && self.runtime?.handlers["library"]==true }
        // Occluded windows defer painting cards until visible. Verify the saved board by ID too.
        waitForPanel(library, "downloaded library", """
          document.documentElement.dataset.libraryPlugin==='ready' && !!document.querySelector('#libnew') &&
             (document.hidden || !!document.querySelector('.libentry')) && !document.querySelector('.live-layer')
        """)
        var saved=false
        library.callAsyncJavaScript("""
            const items=await window.atlasHost.api('items?view=index');
            return items.some(item=>item.id===id && item.kind==='board');
        """, arguments:["id":id],in:nil,in:.page) { result in
            guard (try? result.get()) as? Bool==true else {stop("board missing from library")}
            saved=true
        }
        wait("saved board"){saved}
        precondition(answers==2 && previous === service && service?.isRunning==true)
        print("PASS explicit Library activation after cancel, same window and saved board")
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
                        answers+=1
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
            for (index, expected) in [
                (3,["library","tasks","projects"]),
                (2,["library","canvas","artifacts","projects","boards","screens"]),
                (1,["library","canvas","artifacts","discussions","tasks","notifications","team","projects","inbox","boards","screens"])
            ] {
                m.showFirstRun()
                idle()
                guard let menu=controls().first(where:{$0.identifier?.rawValue=="atlas.starter"}) as? NSPopUpButton else {stop("no starter menu")}
                menu.selectItem(at:index)
                guard NSApp.sendAction(menu.action!,to:menu.target,from:menu),let button=action("atlas.startKit"),button.isEnabled else {stop("starter unavailable")}
                button.performClick(nil)
                idle()
                wait("starter set \(index)"){self.windows.count==1 && self.windows[0].isLibrary}
                var accepted=false
                Task { @MainActor in
                    do {
                        let c=try await host.catalog()
                        let actual=Set(c.plugins.filter(\.enabled).map(\.manifest.id))
                        if actual != Set(expected.map{"atlas."+$0}) {stop("Unexpected set: "+actual.sorted().joined(separator:", "))}
                        accepted=true
                    } catch {stop("cannot read preset")}
                }
                wait("exact active set"){accepted}
                guard !window.isVisible else {stop("starter kept extra manager")}
                windows[0].close()
                wait("closed kit"){self.windows.isEmpty}
                m.show(from:nil)
                idle()
                removeAll()
            }
            print("PASS Personal, Design, Team, exact independent sections and no extra windows")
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
