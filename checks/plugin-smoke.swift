import AppKit
import WebKit

@main
struct PluginSmoke {
    @MainActor static func wait(_ message: String, _ condition: () -> Bool) {
        let deadline = Date().addingTimeInterval(15)
        while !condition() {
            if Date() > deadline { fatalError(message) }
            RunLoop.current.run(until: Date().addingTimeInterval(0.02))
        }
    }

    @MainActor static func main() throws {
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        app.finishLaunching()
        let env = ProcessInfo.processInfo.environment
        precondition(env["ATLAS_TESTING"] == "1")
        let state = URL(fileURLWithPath: env["ATLAS_STATE_DIR"]!, isDirectory: true)
        let binaries = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
        let manager = PluginManager(binaries: binaries, state: state, label: { ru,_ in ru })
        let source = NSWindow(contentRect:NSRect(x:0,y:0,width:300,height:160),styleMask:[.titled],backing:.buffered,defer:false)
        let field = NSTextField(string:"Сохранить черновик")
        source.contentView?.addSubview(field)
        source.makeKeyAndOrderFront(nil)
        source.makeFirstResponder(field)
        let link = PluginLink(URL(string:"atlas://plugin#id=atlas.selection&command=atlas.selection.inspect&document=local&screen=a&revision=7")!)!
        precondition(PluginLink(URL(string:"atlas://plugin#id=x&id=y&command=c&document=local&screen=a&revision=7")!) == nil)
        let window = manager.window!
        func all(_ node:NSView) -> [NSView] { [node]+node.subviews.flatMap(all) }
        func buttons() -> [NSButton] { all(window.contentView!).compactMap { $0 as? NSButton } }
        func snap(_ name:String) throws {
            let view = window.contentView!
            view.layoutSubtreeIfNeeded()
            guard let bitmap = view.bitmapImageRepForCachingDisplay(in:view.bounds) else { fatalError("no image") }
            view.cacheDisplay(in:view.bounds,to:bitmap)
            try bitmap.representation(using:.png,properties:[:])!.write(to:URL(fileURLWithPath:CommandLine.arguments[2]).appendingPathComponent(name+".png"))
        }
        func answer(_ name:String) {
            var attempts=0
            let timer = Timer(timeInterval:0.1,repeats:true) { timer in
                MainActor.assumeIsolated {
                    attempts += 1
                    if attempts > 70 {fatalError("no confirmation")}
                    guard let view=app.modalWindow?.contentView else {return}
                    if let b=all(view).compactMap({$0 as? NSButton}).first(where:{$0.title==name}){
                        timer.invalidate()
                        b.performClick(nil)
                    }
                }
            }
            RunLoop.current.add(timer, forMode:.modalPanel)
        }
        manager.show(from:source)
        wait("no install button"){ buttons().contains{$0.title=="Установить…"} }
        try snap("catalog")
        answer("Отмена")
        manager.show(from:source,link:link)
        wait("cancel did not dismiss"){ !window.isVisible }
        precondition(field.stringValue=="Сохранить черновик" && source.firstResponder === field.currentEditor())
        print("PASS declined link, original focus and draft retained")
        answer("Подключить")
        manager.show(from:source,link:link)
        func panel() -> PluginPanel? {
            app.windows.compactMap{$0.windowController as? PluginPanel}.first{$0.window?.isVisible==true}
        }
        wait("no SDK result"){
            if let error=panel()?.failure {fatalError(error)}
            return panel()?.applied == link.target
        }
        guard let web=panel()?.window?.contentView?.subviews.compactMap({$0 as? WKWebView}).first else { fatalError("panel missing") }
        var rendered=false
        web.evaluateJavaScript("document.body.innerText") { answer,_ in
            rendered=(answer as? String)?.contains("Счёт и доставка")==true
        }
        wait("no Vue text"){rendered}
        try snap("installed")
        print("PASS confirmed link, rendered Vue and verified command at revision 7")
        var askedForSelection = false
        manager.selectedScreen = { askedForSelection = true; return link.target }
        let command = buttons().compactMap { $0 as? NSPopUpButton }.flatMap { $0.itemArray }
            .first { $0.title=="Показать выделение" }!
        app.sendAction(command.action!, to:command.target, from:command)
        wait("manual command reused link"){askedForSelection && panel()?.applied == link.target}
        precondition(web.superview==nil)
        func selection() -> NSSwitch? {
            all(window.contentView!).compactMap{$0 as? NSSwitch}.first{$0.identifier?.rawValue=="atlas.selection"}
        }
        guard selection() != nil, let pinned=panel() else { fatalError("no toggle") }
        let package = state.appendingPathComponent("PluginCatalog/atlas.selection.atlasplugin")
        let original = try Data(contentsOf: package)
        func bytes(_ changes: [String:Any], code: String? = nil) throws -> Data {
            var file = try JSONSerialization.jsonObject(with: original) as! [String:Any]
            var manifest = file["manifest"] as! [String:Any]
            manifest.merge(changes) { _, value in value }
            file["manifest"] = manifest
            if let code { file["js"] = code }
            return try JSONSerialization.data(withJSONObject: file)
        }
        let frame = pinned.window!.frame
        let first = pinned.window!.contentView!.subviews.compactMap{$0 as? WKWebView}.first!
        source.makeKeyAndOrderFront(nil)
        source.makeFirstResponder(field)
        let draft = field.currentEditor()!
        draft.string = "Незавершённый ввод"
        let modified = try bytes(["name":"Панель после правки"])
        try modified.write(to: package, options: .atomic)
        wait("no atomic reload"){pinned.window?.title == "Панель после правки"}
        func livePanel() -> WKWebView {
            precondition(panel() === pinned && pinned.applied == link.target && pinned.window?.frame == frame)
            precondition(source.firstResponder === draft && draft.string == "Незавершённый ввод")
            let views = pinned.window!.contentView!.subviews.compactMap{$0 as? WKWebView}
            precondition(views.count == 1)
            return views[0]
        }
        let current = livePanel()
        precondition(current !== first && first.superview == nil)
        func reject(_ invalid: Data) throws {
            let failure = pinned.failure
            try invalid.write(to: package, options: .atomic)
            wait("invalid replacement accepted"){pinned.failure != failure && pinned.failure != nil}
            precondition(livePanel() === current && pinned.window?.title == "Панель после правки")
        }
        try reject(bytes(["permissions":["selection.read", "document.read"]]))
        try reject(Data("bad JSON".utf8))
        try reject(bytes([:], code: "throw Error('test')"))
        var oldTitle: String?
        current.evaluateJavaScript("document.body.innerText") { answer,_ in oldTitle=answer as? String }
        wait("lost panel during reload"){oldTitle?.contains("Счёт и доставка")==true}
        try original.write(to: package)
        wait("failed restore after invalid package"){pinned.failure == nil && current.superview == nil}
        precondition(livePanel() !== current)
        print("PASS hot reload, atomic and direct writes, invalid code rollback, focused draft and selection retained")
        func toggle(_ control:NSSwitch, _ state:NSControl.StateValue) {
            control.state=state
            precondition(app.sendAction(control.action!,to:control.target,from:control))
            wait("switch not applied"){!manager.busy && selection()?.state==state}
        }
        toggle(selection()!,.off)
        precondition(panel()===pinned && pinned.applied==nil)
        precondition(!all(pinned.window!.contentView!).contains{$0 is WKWebView})
        toggle(selection()!,.on)
        wait("panel was not restored"){panel()===pinned && pinned.applied==link.target}
        toggle(selection()!,.off)
        print("PASS panel unloaded and same window resumed")
        var library = false
        manager.libraryEnabled = { library }
        manager.setLibrary = { library = $0 }
        manager.close()
        manager.show(from:source)
        func button(_ name:String) -> NSButton? { buttons().first{$0.title==name} }
        wait("no reload"){ !manager.busy && selection()?.state == .off }
        answer("Подключить")
        manager.show(from:source,link:link)
        wait("no reconnect"){panel()?.applied == link.target}
        button("Включить")!.performClick(nil)
        precondition(library)
        answer("Отмена")
        button("Выключить всё…")!.performClick(nil)
        precondition(library && panel()?.applied == link.target)
        answer("Выключить")
        button("Выключить всё…")!.performClick(nil)
        wait("disable all"){!library && panel()?.applied==nil && selection()?.state == .off}
        button("Включить")!.performClick(nil)
        precondition(library)
        print("PASS reconnect, cancel, disable all and restore via native controls")
        manager.close()
        source.orderOut(nil)
    }
}
