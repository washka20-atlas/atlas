import AppKit
import WebKit
import UniformTypeIdentifiers
import UserNotifications

private let environment = ProcessInfo.processInfo.environment
private let isTesting = environment["ATLAS_TESTING"] == "1"

private let languageKey = "AtlasLanguage"
private var language: String = {
    if !isTesting, let saved = UserDefaults.standard.string(forKey: languageKey), ["ru", "en"].contains(saved) {
        return saved
    }
    return Locale.preferredLanguages.first?.hasPrefix("ru") == true ? "ru" : "en"
}()
private func label(_ ru: String, _ en: String) -> String { language == "ru" ? ru : en }
private var appName: String { label("Атлас", "Atlas") }

private func eventID(_ value: String) -> Bool {
    value.utf8.count == 32 && value.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
}

private func sharedProject(_ value: String) -> Bool {
    value.hasPrefix("shared-") && eventID(String(value.dropFirst(7)))
}

private func projectPage(_ id: String, origin: URL) -> URL? {
    guard sharedProject(id) else { return nil }
    return URL(string: "/index.html?library#project=\(id)", relativeTo: origin)?.absoluteURL
}

private func atlasLink(_ input: URL, origin: URL) -> URL? {
    guard let link = URLComponents(url: input, resolvingAgainstBaseURL: false),
          link.scheme?.lowercased() == "atlas", link.user == nil, link.password == nil,
          link.port == nil, link.query == nil, link.path.isEmpty, link.fragment?.isEmpty == false,
          input.absoluteString.utf8.count <= 32768,
          let host = link.host?.lowercased(), ["invite", "frame"].contains(host),
          let encoded = input.absoluteString.addingPercentEncoding(withAllowedCharacters: .alphanumerics),
          var page = URLComponents(url: origin.appendingPathComponent("index.html"), resolvingAgainstBaseURL: false)
    else { return nil }
    page.query = "library"
    page.percentEncodedFragment = (host == "invite" ? "invite=" : "target=") + encoded
    return page.url
}

final class AtlasApp: NSObject, NSApplicationDelegate, UNUserNotificationCenterDelegate {
    private var iconVariant = ""
    private let updates = AtlasUpdates(testing: isTesting)
    private var pendingFailure: (String, Int)?
    private var service: Process?
    private var lifetime: Pipe?
    private var stopping = false
    private var origin: URL?
    private var windows: [AtlasWindow] = []
    private var recovery: RecoveryWindow?
    private var plugins: PluginManager?
    private var startupLinks: [URL] = []
    private var ready = false
    private var libraryStarted = false
    private var components: AppComponents?
    private var minimal: Bool { Bundle.main.url(forResource:"Components",withExtension:"json") != nil }
    private var pendingCreate = false
    private var checkingFromManager = false
    private var binaries: URL? { Bundle.main.executableURL?.deletingLastPathComponent() }
    private var hasLibrary: Bool {
        if minimal { return components?.desktop != nil }
        guard let host = binaries?.appendingPathComponent("atlas-host") else { return false }
        return FileManager.default.isExecutableFile(atPath: host.path) &&
            FileManager.default.isExecutableFile(atPath: host.deletingLastPathComponent().appendingPathComponent("atlas-core").path)
    }
    private var pendingLinks: [URL] = []
    private var pendingProject: String?
    private var pendingCanvas: String?
    private var recentEvents: [String] = []
    private let notificationKey = "AtlasNotificationsEnabled"
    private var notificationService = false
    private var runtime: PluginRuntime?
    private var notificationsEnabled: Bool {
        notificationService && !isTesting && UserDefaults.standard.bool(forKey: notificationKey)
    }

    static func launch() {
        let app = NSApplication.shared
        let delegate = AtlasApp()
        app.delegate = delegate
        app.setActivationPolicy(.regular)
        withExtendedLifetime(delegate) { app.run() }
    }

    func applicationWillFinishLaunching(_ notification: Notification) {
        if !isTesting { UNUserNotificationCenter.current().delegate = self }
    }

    func applyIcon(_ mode: String) {
        let systemDark = NSApp.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let variant = mode == "dark" || (mode == "system" && systemDark) ? "dark" : "light"
        guard iconVariant != variant,
              let file = Bundle.main.resourceURL?.appendingPathComponent((minimal ? "" : "ROOT/ui/")+"atlas-\(variant).png"),
              let image = NSImage(contentsOf: file) else { return }
        NSApp.applicationIconImage = image
        iconVariant = variant
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        applyIcon("system")
        buildMenu()
        if minimal {
            Task { @MainActor in await self.startMinimal() }
            return
        }
        finishStartup()
    }

    @MainActor private func startMinimal() async {
        guard let binaries,let state=profileDirectory() else { return }
        do {
            try FileManager.default.createDirectory(at:state,withIntermediateDirectories:true,attributes:[.posixPermissions:0o700])
            let store=try AppComponents(state:state,binaries:binaries,label:label)
            components=store
            let host=PluginHost(binaries:binaries,state:state)
            let catalog=try await host.catalog()
            try await store.inspect()
            let installed=Set(catalog.plugins.filter(\.installed).map(\.manifest.id))
            let enabled=Set(catalog.plugins.filter(\.enabled).map(\.manifest.id))
            if store.hasFiles { try await store.prune(installed) }
            ready=true
            if CommandLine.arguments.contains("--safe-mode") {
                showRecovery()
                return
            }
            guard let manager=managerForProfile() else { return }
            startUpdates()
            if !store.info(enabled).isEmpty || (!isTesting && UserDefaults.standard.bool(forKey:RecoveryWindow.manualStart)) {
                manager.showFirstRun()
            } else if !enabled.isDisjoint(with:["atlas.library","atlas.inbox","atlas.projects","atlas.boards","atlas.screens","atlas.tasks","atlas.discussions"]) {
                launchLibrary()
            } else if enabled.contains("atlas.canvas") {
                openWorkspace(resume:true)
            } else {
                if catalog.plugins.contains(where:{$0.enabled && $0.manifest.panel=="service"}) { startBackground() }
                if enabled.contains("atlas.artifacts") { manager.openArtifacts() }
                else { manager.showFirstRun() }
            }
            openStartupLinks()
        } catch {
            ready=true
            diagnostic("load","unavailable")
            showRecovery()
        }
    }

    private func finishStartup() {
        ready = true
        if CommandLine.arguments.contains("--safe-mode") || !hasLibrary {
            showRecovery()
        } else if !isTesting && UserDefaults.standard.bool(forKey: RecoveryWindow.manualStart) {
            showPlugins()
        } else {
            launchLibrary()
        }
        openStartupLinks()
    }

    private func openStartupLinks() {
        guard !startupLinks.isEmpty else { return }
        let links = startupLinks
        startupLinks.removeAll()
        application(NSApp, open:links)
    }

    @objc private func showPlugins() { presentPlugins(nil) }

    private func presentPlugins(_ link: PluginLink?) {
        MainActor.assumeIsolated { showManager(link) }
    }

    @MainActor private func showManager(_ link: PluginLink?) {
        guard let manager=managerForProfile() else{return}
        let source = NSApp.keyWindow
        if let window = windows.first(where: { $0.window === source }) {
            if link == nil && window.openPluginSettings() { return }
            manager.selectedScreen = { [weak window] in await window?.selectedScreen() }
        } else if source === recovery?.window {
            manager.selectedScreen = { [weak self] in self?.recovery?.selection }
        }
        manager.show(from:source,link:link)
    }

    @objc private func showArtifacts(){openArtifact(nil)}
    @objc func openFile() {
        MainActor.assumeIsolated { managerForProfile()?.openArtifacts(importFile:true) }
    }

    @MainActor func requestLibrary(_ window:AtlasWindow, action:String) {
        switch action {
        case "mount":
            if let manager=managerForProfile() { window.mountPlugin(manager,library:true) }
        case "enable":
            managerForProfile()?.enableHome { [weak window] in window?.openPendingCanvas() }
        case "plugins": showPlugins()
        case "openFile": openFile()
        default: break
        }
    }
    @objc private func showCanvas() {
        MainActor.assumeIsolated { managerForProfile()?.openCanvas() }
    }

    @MainActor private func openWorkspace(resume:Bool=false) {
        let path=resume ? "/index.html?resume=canvas" : "/index.html?workspace=1"
        guard let origin,libraryStarted else {
            pendingCanvas=path
            if !libraryStarted {launchLibrary()}
            return
        }
        openWindow(URL(string:path,relativeTo:origin)?.absoluteURL)
    }

    @MainActor func requestCanvas(_ window:AtlasWindow, enable:Bool) {
        guard let manager=managerForProfile() else{return}
        if enable {
            manager.enableCanvas { [weak window] in window?.openPendingCanvas() }
        } else {
            window.mountPlugin(manager,library:false)
        }
    }

    func openArtifact(_ id:String?){
        MainActor.assumeIsolated {managerForProfile()?.openArtifacts(id)}
    }
    @MainActor fileprivate func managerForProfile() -> PluginManager? {
        guard let state = profileDirectory(), let binaries else { return nil }
        if plugins == nil {
            let manager = PluginManager(binaries:binaries, state:state, label:label)
            manager.workspaceChanged = { [weak self] in self?.windows.forEach { $0.pluginsChanged() } }
            if let components {
                manager.usesDownloads=true
                manager.sdkHost={components.desktop?.appendingPathComponent("Resources/AtlasPluginHost.js")}
                manager.componentInfo={components.info($0)}
                manager.downloadBytes={components.missingBytes($0)}
                manager.hasComponents={components.hasFiles}
                manager.ensureComponents={ids in try await components.ensure(ids)}
                manager.pruneComponents={ [weak self] ids in
                    if !AppComponents.required(ids).contains("desktop"), let self {
                        guard self.windows.isEmpty else {throw PluginFailure(message:label("Сначала закройте документы.","Close your documents first."))}
                        if self.libraryStarted { self.setLibrary(false) }
                        for _ in 0..<150 {
                            if self.service==nil {break}
                            try await Task.sleep(nanoseconds:100_000_000)
                        }
                        guard self.service==nil else {throw PluginFailure(message:label("Служба ещё завершает работу. Повторите удаление.","Still shutting down. Try removing again."))}
                    }
                    try await components.prune(ids)
                }
                manager.createBoard={ [weak self] in self?.createBoard() }
            }
            manager.libraryEnabled = { [weak self] in self?.libraryStarted == true }
            manager.recover = { [weak self] in self?.showRecovery() }
            manager.setLibrary = { [weak self] enabled in self?.setLibrary(enabled) }
            manager.startBackground = { [weak self] in self?.startBackground() }
            manager.hasWindows = { [weak self] in self?.windows.isEmpty == false }
            manager.flushCommands = { [weak self] ids in
                for window in self?.windows ?? [] { try await window.flushCommands(ids) }
            }
            manager.checkServices = { [weak self] names in
                guard let self, self.libraryStarted else { return }
                _ = try await self.serviceRequest("services/check", ["disable": names])
            }
            manager.applyPlugins = { [weak self] changed in
                guard let self, self.libraryStarted else { return }
                try await self.applyPlugins(changed)
            }
            manager.openWorkspace = { [weak self] in self?.openWorkspace() }
            manager.resumeCanvas = { [weak self] in self?.openWorkspace(resume:true) }
            manager.openHome = { [weak self] in self?.launchLibrary() }
            manager.flushLibraries = { [weak self] in
                for window in self?.windows ?? [] where window.isLibrary {
                    try await window.flushLibrary()
                }
            }
            manager.canvasCount = { [weak self] in self?.windows.filter(\.hasCanvas).count ?? 0 }
            manager.flushCanvases = { [weak self] in
                for window in self?.windows ?? [] where window.hasCanvas {
                    try await window.flushCanvas()
                }
            }
            manager.openBoard = { [weak self] id in
                guard let self, self.libraryStarted,let origin=self.origin,
                      var url=URLComponents(url:origin.appendingPathComponent("index.html"),resolvingAgainstBaseURL:false) else{return}
                url.queryItems=[URLQueryItem(name:"item",value:id)]
                self.openWindow(url.url)
            }
            manager.selectedScreen = { [weak self] in
                guard let self else { return nil }
                if self.recovery?.window?.isVisible == true, let target = self.recovery?.selection { return target }
                return await self.windows.last?.selectedScreen()
            }
            plugins = manager
        }
        return plugins
    }

    @MainActor private func serviceRequest(_ path: String, _ body: [String: Any], id:String?=nil) async throws -> Data {
        guard let origin else {
            throw PluginFailure(message:label("Служба ещё запускается. Попробуйте снова.", "The local service is starting. Try again."))
        }
        var url = origin.appendingPathComponent("api/" + path)
        if let id {url.append(queryItems:[URLQueryItem(name:"id",value:id)])}
        var request = URLRequest(url:url, timeoutInterval:15)
        request.httpMethod = "POST"
        request.httpBody = try JSONSerialization.data(withJSONObject:body)
        request.setValue("application/json",forHTTPHeaderField:"Content-Type")
        request.setValue("1",forHTTPHeaderField:"X-Atlas-Client")
        let (data,reply) = try await URLSession.shared.data(for:request)
        guard self.origin == origin, let http = reply as? HTTPURLResponse, http.url == url else {
            throw URLError(.badServerResponse)
        }
        guard http.statusCode == 200 else {
            let reason = try? JSONDecoder().decode([String:String].self,from:data)["error"]
            throw PluginFailure(message:reason ?? label("Проверьте состояние локальной службы.", "Check the local service."))
        }
        return data
    }

    @MainActor private func applyPlugins(_ changed: [String]) async throws {
        let data = try await serviceRequest("services",[:])
        let next = try JSONDecoder().decode(PluginRuntime.self,from:data)
        runtime = next
        let notifications = next.services["notifications"] == true
        if notificationService != notifications {
            notificationService = notifications
            buildMenu()
        }
        var failure: Error?
        for controller in windows {
            do { try await controller.applyPlugins(next,changed:changed) }
            catch { failure = error }
        }
        if let failure { throw failure }
    }

    @MainActor func updatePlugins(in controller: AtlasWindow) {
        guard let runtime else { return }
        Task { [weak controller] in
            guard let controller, self.runtime == runtime else { return }
            do { try await controller.applyPlugins(runtime,changed:[]) }
            catch { self.diagnostic("load","unavailable") }
        }
    }

    private func setLibrary(_ enabled:Bool) {
        if !isTesting { UserDefaults.standard.set(!enabled, forKey: RecoveryWindow.manualStart) }
        if enabled {
            if !libraryStarted { launchLibrary() }
            return
        }
        libraryStarted = false
        MainActor.assumeIsolated {plugins?.libraryChanged(false)}
        pendingLinks.removeAll()
        pendingProject = nil
        pendingCanvas = nil
        pendingCreate = false
        for controller in windows { controller.close() }
        disconnect()
    }

    private func disconnect() {
        runtime = nil
        notificationService = false
        buildMenu()
        origin = nil
        let pipe = lifetime
        lifetime = nil
        try? pipe?.fileHandleForWriting.close()
    }

    @objc private func showRecovery() {
        guard let state = profileDirectory(), let binaries else { return }
        if recovery == nil {
            recovery = RecoveryWindow(state: state, binaries: binaries, testing: isTesting, label: label) { [weak self] in
                guard let self else{return}
                if self.minimal { MainActor.assumeIsolated {self.managerForProfile()?.showHome()} }
                else {self.launchLibrary()}
            }
            if let components {
                recovery?.prepareRecovery = {
                    if components.desktop == nil {
                        let alert=NSAlert()
                        alert.messageText=label("Скачать файлы для восстановления?", "Download files for recovery?")
                        alert.informativeText=components.info(["atlas.library"])
                        alert.addButton(withTitle:label("Скачать и восстановить", "Download and restore"))
                        alert.addButton(withTitle:label("Отмена", "Cancel"))
                        guard alert.runModal() == .alertFirstButtonReturn else { throw CancellationError() }
                    }
                    try await components.ensure(["atlas.library"])
                }
            }
            recovery?.manage = { [weak self] in self?.showPlugins() }
        }
        recovery?.showWindow(nil)
    }

    private func startUpdates() {
        if updates.changed == nil {
            updates.changed = { [weak self] in self?.publishUpdates() }
            updates.checkPlugins = { [weak self] in
                MainActor.assumeIsolated {self?.managerForProfile()?.checkFeed(manual:false)}
            }
            updates.start()
        }
    }

    @MainActor private func createBoard() {
        guard !pendingCreate else { return }
        pendingCreate=true
        if let origin {
            Task { @MainActor in
                if let url=await self.createBoardURL(origin) { self.openWindow(url) }
            }
        } else if !libraryStarted {
            launchLibrary()
        } else if windows.isEmpty {
            openWindow(nil)
        }
    }

    @MainActor private func createBoardURL(_ origin:URL) async -> URL? {
        defer { pendingCreate=false }
        let id=UUID().uuidString.lowercased()
        let title=label("Новая доска","New board")
        let pkg:[String:Any]=["schema":1,"key":id,"name":title,"screens":[],"files":[String:String]()]
        let item:[String:Any]=["id":id,"kind":"board","title":title,"count":0,
                               "time":Int(Date().timeIntervalSince1970*1000),"package":pkg]
        do {
            _=try await serviceRequest("items",["rev":0,"value":item],id:id)
            return URL(string:"/index.html?item="+id,relativeTo:origin)?.absoluteURL
        } catch {
            let alert=NSAlert()
            alert.messageText=label("Не удалось создать доску","Could not create board")
            alert.informativeText=error.localizedDescription
            alert.runModal()
            return nil
        }
    }

    private func startBackground() {
        guard !libraryStarted,hasLibrary else{return}
        libraryStarted=true
        startUpdates()
        startService()
    }

    private func launchLibrary() {
        guard hasLibrary else {
            pendingCreate=false
            if minimal { showPlugins() } else {showRecovery()}
            return
        }
        recovery?.close()
        if libraryStarted { newWindow(); return }
        libraryStarted = true
        startUpdates()
        if windows.isEmpty { newWindow() }
        startService()
    }

    @objc func newWindow() {
        if libraryStarted {
            if minimal, let runtime, runtime.handlers["library"] != true, runtime.handlers["sections"] != true,
                runtime.services["tasks"] != true, runtime.services["discussions"] != true {
                if runtime.handlers["canvas"] == true { MainActor.assumeIsolated {openWorkspace(resume:windows.isEmpty)} }
                else {showPlugins()}
            } else {openWindow(nil)}
        } else if minimal {showPlugins()} else { showRecovery() }
    }

    func application(_ application: NSApplication, open urls: [URL]) {
        guard ready else { startupLinks.append(contentsOf: urls.prefix(16 - startupLinks.count)); return }
        for url in urls.prefix(16) {
            if let link = PluginLink(url) {
                presentPlugins(link)
                continue
            }
            guard atlasLink(url, origin: URL(string:"http://127.0.0.1")!) != nil else { continue }
            let invitation = url.host?.lowercased() == "invite"
            if minimal && invitation && libraryStarted && origin == nil {
                if startupLinks.count < 16 { startupLinks.append(url) }
                continue
            }
            if minimal && (!libraryStarted || runtime?.handlers["library"] != true ||
                           (invitation && runtime?.services["team"] != true)) {
                MainActor.assumeIsolated {
                    managerForProfile()?.enableHome(invitation:invitation) { [weak self] in
                        guard let self else{return}
                        if let origin=self.origin, let target=atlasLink(url,origin:origin) {self.openWindow(target)}
                        else if self.pendingLinks.count<16 {
                            self.pendingLinks.append(url)
                            if !self.libraryStarted {self.launchLibrary()}
                            else if self.windows.isEmpty {self.openWindow(nil)}
                        }
                    }
                }
                continue
            }
            if !libraryStarted {
                guard hasLibrary else { if minimal {showPlugins()} else {showRecovery()}; continue }
                let focus = NSApp.keyWindow
                let responder = focus?.firstResponder
                let alert = NSAlert()
                alert.messageText = label("Включить библиотеку для этой ссылки?", "Enable the library for this link?")
                alert.informativeText = label("Откроется новое окно. Права доступа проверит проект.", "A new window will open. Project permissions still apply.")
                alert.addButton(withTitle:label("Включить", "Enable"))
                alert.addButton(withTitle:label("Отмена", "Cancel"))
                guard alert.runModal() == .alertFirstButtonReturn else {
                    focus?.makeKeyAndOrderFront(nil)
                    if let responder { focus?.makeFirstResponder(responder) }
                    continue
                }
                setLibrary(true)
            }
            if let origin, let target = atlasLink(url, origin: origin) { openWindow(target) }
            else if pendingLinks.count < 16 { pendingLinks.append(url) }
        }
    }

    func openWindow(_ url: URL?) {
        let controller = AtlasWindow(owner: self)
        windows.append(controller)
        controller.showWindow(nil)
        if let origin { controller.start(origin: origin, page: url) }
    }

    func closed(_ controller: AtlasWindow) {
        if let window=controller.window { MainActor.assumeIsolated {plugins?.dismissEditors(in:window)} }
        windows.removeAll { $0 === controller }
    }

    @MainActor func canClose(_ window:NSWindow) -> Bool {plugins?.canCloseEditor(in:window) ?? true}

    func applicationShouldTerminate(_ sender:NSApplication) -> NSApplication.TerminateReply {
        MainActor.assumeIsolated {
            guard plugins?.canCloseEditor() != false else {return .terminateCancel}
            let pending=windows.filter { $0.hasCanvas || $0.isLibrary }
            guard !pending.isEmpty else {return .terminateNow}
            Task { @MainActor in
                for controller in pending {
                    if !(await controller.finishWrites()) {
                        sender.reply(toApplicationShouldTerminate:false)
                        return
                    }
                }
                sender.reply(toApplicationShouldTerminate:true)
            }
            return .terminateLater
        }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag { newWindow() }
        return true
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    func applicationWillTerminate(_ notification: Notification) {
        stopping = true
        try? lifetime?.fileHandleForWriting.close()
        if let service, service.isRunning { service.terminate() }
    }

    func diagnostic(_ operation: String, _ code: String, line: Int = #line) {
        guard let origin else {
            pendingFailure = (operation, line)
            return
        }
        let fields: [String: Any] = ["action": "debug_event", "area": "app", "operation": operation,
                                     "code": code, "trace": ["main.swift:\(line)"]]
        var request = URLRequest(url: origin.appendingPathComponent("api/team"), timeoutInterval: 3)
        request.httpMethod = "POST"
        request.setValue("1", forHTTPHeaderField: "X-Atlas-Client")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try? JSONSerialization.data(withJSONObject: fields)
        URLSession.shared.dataTask(with: request).resume()
    }

    private func profileDirectory() -> URL? {
        let files = FileManager.default
        let standardState = files.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("AtlasCanvas")
        let state: URL
        if isTesting {
            guard let path = environment["ATLAS_STATE_DIR"], path.hasPrefix("/"), path != "/",
                  URL(fileURLWithPath: path).resolvingSymlinksInPath().path != standardState.resolvingSymlinksInPath().path
            else {
                showFailure(label("Для проверки нужна отдельная папка библиотеки.", "Tests require a separate library folder.")); return nil
            }
            state = URL(fileURLWithPath: path, isDirectory: true).resolvingSymlinksInPath()
        } else {
            state = standardState
        }
        return state
    }

    private func startService() {
        // A closing host still owns its profile until the termination callback.
        guard service == nil else { return }
        guard let state = profileDirectory() else { return }
        let resources=components?.desktop?.appendingPathComponent("Resources") ?? Bundle.main.resourceURL
        guard let binaries, let root = resources?.appendingPathComponent("ROOT"), hasLibrary
        else { showRecovery(); return }
        let child = Process(), input = Pipe(), output = Pipe()
        child.executableURL = binaries.appendingPathComponent("atlas-core")
        child.arguments = [state.appendingPathComponent("library.sqlite3").path, "legacy-host",
                           "--root", root.path, "--state", state.path] + (isTesting ? ["--port", "0"] : [])
        var env = environment
        env["PATH"] = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
        for (key, name) in [("ATLAS_RELAY_BINARY", "atlas-sync"), ("ATLAS_INTERNET_BINARY", "atlas-internet")] {
            let path = binaries.appendingPathComponent(name).path
            env[key] = FileManager.default.isExecutableFile(atPath: path) ? path : nil
        }
        child.environment = env
        child.currentDirectoryURL = root
        child.standardInput = input
        child.standardOutput = output
        child.terminationHandler = { [weak self] task in
            DispatchQueue.main.async {
                guard let self, self.service === task, !self.stopping else { return }
                self.service = nil; self.origin = nil
                if self.lifetime == nil {
                    if self.libraryStarted { self.startService() }
                    return
                }
                self.diagnostic("subprocess", "exit")
                self.showFailure(label("Встроенная служба остановилась. Проверьте свободное место и доступ к папке библиотеки.", "The local service stopped. Check free disk space and access to the library folder."))
            }
        }
        service = child; lifetime = input
        do { try child.run() } catch {
            service = nil; diagnostic("launch", "unavailable"); showFailure(error.localizedDescription); return
        }
        DispatchQueue.global(qos: .userInitiated).async {
            let bytes = output.fileHandleForReading.availableData
            guard let text = String(data: bytes, encoding: .utf8),
                  let url = URL(string: text.trimmingCharacters(in: .whitespacesAndNewlines)),
                  url.scheme == "http", url.host == "127.0.0.1", url.port != nil,
                  url.user == nil, url.password == nil, url.query == nil, url.fragment == nil else {
                if child.isRunning { child.terminate() }
                return
            }
            DispatchQueue.main.async {
                guard self.service === child, self.lifetime != nil, !self.stopping else { return }
                self.origin = url
                let create = self.pendingCreate
                Task { @MainActor in
                    guard self.service === child, self.origin == url else { return }
                    do { try await self.applyPlugins([]) }
                    catch { self.diagnostic("load","unavailable") }
                    guard self.service === child, self.origin == url else { return }
                    self.openStartupLinks()
                    if create {
                        if let created=await self.createBoardURL(url), self.origin==url {
                            self.windows.first?.start(origin:url,page:created)
                        } else if self.origin==url { self.windows.first?.start(origin:url,page:nil) }
                    }
                }
                self.plugins?.libraryChanged(true)
                if let (action, line) = self.pendingFailure {
                    self.pendingFailure = nil
                    self.diagnostic(action, action == "subprocess" ? "exit" : "unavailable", line: line)
                }
                var pages = self.pendingLinks.compactMap { atlasLink($0, origin: url) }
                self.pendingLinks.removeAll()
                if let path=self.pendingCanvas, let workspace=URL(string:path,relativeTo:url)?.absoluteURL {
                    pages.append(workspace)
                    self.pendingCanvas=nil
                }
                if let project = self.pendingProject, let page = projectPage(project, origin: url) {
                    pages.append(page)
                    self.pendingProject = nil
                }
                for window in self.windows.dropFirst(create ? 1 : 0) {
                    window.start(origin: url, page: pages.isEmpty ? nil : pages.removeFirst())
                }
                for page in pages { self.openWindow(page) }
            }
        }
    }

    private func showFailure(_ message: String) {
        if isTesting {
            FileHandle.standardError.write(Data((message + "\n").utf8))
            NSApp.terminate(nil)
            return
        }
        let alert = NSAlert()
        alert.messageText = label("Не удалось открыть библиотеку", "Couldn’t open the library")
        alert.informativeText = message
        alert.addButton(withTitle: label("Повторить", "Try Again"))
        alert.addButton(withTitle: label("Восстановление", "Recovery"))
        alert.addButton(withTitle: label("Выйти", "Quit"))
        switch alert.runModal() {
        case .alertFirstButtonReturn: startService()
        case .alertSecondButtonReturn:
            libraryStarted = false
            showRecovery()
        default: NSApp.terminate(nil)
        }
    }

    func setLanguage(mode: String, lang: String) {
        guard ["system", "ru", "en"].contains(mode), ["ru", "en"].contains(lang),
              mode == "system" || mode == lang else { return }
        if !isTesting { UserDefaults.standard.set(mode, forKey: languageKey) }
        guard language != lang else { return }
        language = lang
        buildMenu()
        windows.forEach { $0.languageChanged() }
    }

    private func publishUpdates() {
        let state = updates.state(language)
        windows.forEach { $0.updateState(state) }
        if checkingFromManager, state["checking"] as? Bool == false {
            checkingFromManager=false
            DispatchQueue.main.async { self.showNativeVersion() }
        }
    }
    private func showNativeVersion() {
        let current=updates.state(language)
        let available=current["available"] as? Bool == true
        let update=NSAlert()
        if !(current["error"] as? String ?? "").isEmpty || current["betaError"] as? Bool == true {
            update.messageText=label("Не удалось проверить обновления","Could not check for updates")
            update.informativeText=label("Проверьте подключение и повторите.","Check your connection and try again.")
            update.addButton(withTitle:label("Закрыть","Close"))
            update.runModal()
            return
        }
        let version=current[available ? "latest" : "version"] as? String ?? ""
        update.messageText=appName+" "+version+(current["beta"] as? Bool == true ? " Beta" : "")
        update.informativeText=current["notes"] as? String ?? ""
        if available { update.addButton(withTitle:label("Обновить…","Update…")) }
        update.addButton(withTitle:label("Закрыть","Close"))
        let beta=NSButton(checkboxWithTitle:label("Получать бета-версии","Get beta releases"),target:nil,action:nil)
        let enabled=current["betaEnabled"] as? Bool == true
        beta.state=enabled ? .on : .off
        beta.sizeToFit()
        update.accessoryView=beta
        let choice=update.runModal()
        if (beta.state == .on) != enabled {updates.handle(enabled ? "betaOff" : "betaOn")}
        else if available && choice == .alertFirstButtonReturn {updates.handle("install")}
    }
    func updateAction(_ action: String, from window: AtlasWindow) {
        if action=="plugins" {
            if !window.openPluginSettings() { MainActor.assumeIsolated {managerForProfile()?.showUpdates()} }
            return
        }
        if action == "state" {
            window.updateState(updates.state(language))
        } else {
            updates.handle(action)
        }
    }
    @objc private func showUpdates(_ sender: NSMenuItem) {
        guard libraryStarted else {
            startUpdates()
            if sender.tag==1 { checkingFromManager=true;updates.handle("check") }
            else {showNativeVersion()}
            return
        }
        if windows.isEmpty { newWindow() }
        let target = windows.first { $0.window?.isKeyWindow == true } ?? windows.last
        target?.showWindow(nil)
        if sender.tag == 1 { updates.handle("check") }
        target?.updateState(updates.state(language), open: true)
    }

    private func buildMenu() {
        let bar = NSMenu()
        func submenu(_ title: String) -> NSMenu {
            let item = NSMenuItem(), menu = NSMenu(title: title)
            item.submenu = menu; bar.addItem(item); return menu
        }
        let app = submenu(appName)
        app.addItem(withTitle: label("Плагины…", "Plugins…"), action: #selector(showPlugins), keyEquivalent: ",").target = self
        app.addItem(withTitle: label("Восстановление…", "Recovery…"), action: #selector(showRecovery), keyEquivalent: "").target = self
        let check = app.addItem(withTitle: label("Проверить обновления…", "Check for Updates…"), action: #selector(showUpdates(_:)), keyEquivalent: "")
        check.target = self; check.tag = 1
        app.addItem(withTitle:label("Что нового", "What’s New"), action:#selector(showUpdates(_:)), keyEquivalent: "").target = self
        app.addItem(.separator())
        app.addItem(withTitle: label("Скрыть Атлас", "Hide Atlas"), action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        app.addItem(withTitle: label("Выйти из Атласа", "Quit Atlas"), action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        let file = submenu(label("Файл", "File"))
        let open = file.addItem(withTitle:label("Открыть файл HTML…","Open HTML File…"),action:#selector(openFile),keyEquivalent:"o")
        open.target=self
        open.keyEquivalentModifierMask = [.command,.shift]
        file.addItem(withTitle:label("Открыть холст…","Open Canvas…"),action:#selector(showCanvas),keyEquivalent:"").target=self
        file.addItem(withTitle:label("Артефакты…","Artifacts…"),action:#selector(showArtifacts),keyEquivalent:"").target=self
        file.addItem(withTitle: label("Новое окно", "New Window"), action: #selector(newWindow), keyEquivalent: "n").target = self
        file.addItem(withTitle: label("Импортировать HTML…", "Import HTML…"), action: #selector(AtlasWindow.importHTML), keyEquivalent: "o")
        file.addItem(withTitle: label("Закрыть окно", "Close Window"), action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        let edit = submenu(label("Правка", "Edit"))
        for (title,action,key) in [(label("Отменить", "Undo"),"undo:","z"),(label("Вырезать", "Cut"),"cut:","x"),(label("Скопировать", "Copy"),"copy:","c"),(label("Вставить", "Paste"),"paste:","v"),(label("Выделить всё", "Select All"),"selectAll:","a")] {
            edit.addItem(withTitle: title, action: NSSelectorFromString(action), keyEquivalent: key)
        }
        let view = submenu(label("Вид", "View"))
        view.addItem(withTitle: label("Библиотека", "Library"), action: #selector(AtlasWindow.home), keyEquivalent: "1")
        view.addItem(withTitle: label("Открыть в браузере", "Open in Browser"), action: #selector(AtlasWindow.inBrowser), keyEquivalent: "b").keyEquivalentModifierMask = [.command,.shift]
        view.addItem(withTitle: label("Скопировать ссылку", "Copy Link"), action: #selector(AtlasWindow.copyLink), keyEquivalent: "l").keyEquivalentModifierMask = [.command,.shift]
        let window = submenu(label("Окно", "Window")); NSApp.windowsMenu = window
        window.addItem(withTitle: label("Свернуть", "Minimize"),action:#selector(NSWindow.performMiniaturize(_:)),keyEquivalent:"m")
        window.addItem(.separator())
        let notifyTitle = notificationsEnabled
            ? label("Выключить уведомления", "Disable Notifications")
            : label("Включить уведомления…", "Enable Notifications…")
        if notificationService {
            window.addItem(withTitle: notifyTitle, action: #selector(toggleNotifications), keyEquivalent: "").target = self
        }
        NSApp.mainMenu = bar
    }

    @objc private func toggleNotifications() {
        guard notificationService, !isTesting else { return }
        let center = UNUserNotificationCenter.current()
        if notificationsEnabled {
            UserDefaults.standard.set(false, forKey: notificationKey)
            center.removeAllPendingNotificationRequests()
            center.removeAllDeliveredNotifications()
            buildMenu()
            return
        }
        center.getNotificationSettings { [weak self] settings in
            if settings.authorizationStatus == .notDetermined {
                center.requestAuthorization(options: [.alert]) { granted, _ in
                    DispatchQueue.main.async { self?.recordPermission(granted) }
                }
            } else {
                DispatchQueue.main.async { self?.recordPermission(settings.authorizationStatus == .authorized) }
            }
        }
    }

    private func recordPermission(_ granted: Bool) {
        UserDefaults.standard.set(granted, forKey: notificationKey)
        buildMenu()
        if !granted {
            let alert = NSAlert()
            alert.messageText = label("Уведомления выключены", "Notifications Are Off")
            alert.informativeText = label(
                "Разрешите уведомления для Атласа в Системных настройках → Уведомления. Затем включите их в меню «Окно».",
                "Allow Atlas in System Settings → Notifications, then enable notifications from the Window menu.")
            alert.runModal()
        }
    }

    func notify(id: String, projectID: String, preview: String?) {
        guard notificationsEnabled, eventID(id), sharedProject(projectID) else { return }
        let key = projectID + "." + id
        guard !recentEvents.contains(key) else { return }
        if recentEvents.count >= 256 { recentEvents.removeFirst() }
        recentEvents.append(key)
        let center = UNUserNotificationCenter.current()
        center.getNotificationSettings { [weak self] settings in
            guard settings.authorizationStatus == .authorized else { return }
            DispatchQueue.main.async {
                guard self?.notificationsEnabled == true else { return }
                let content = UNMutableNotificationContent()
                content.title = appName
                let text = preview?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                content.body = text.isEmpty ? label("В проекте есть обновление", "A shared project has an update") : String(text.prefix(120))
                content.userInfo = ["projectID": projectID]
                center.add(UNNotificationRequest(identifier: key, content: content, trigger: nil)) { error in
                    if error != nil { NSLog("Atlas: notification could not be scheduled") }
                }
            }
        }
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                withCompletionHandler completion: @escaping () -> Void) {
        let project = response.notification.request.content.userInfo["projectID"] as? String
        let opened = response.actionIdentifier == UNNotificationDefaultActionIdentifier
        DispatchQueue.main.async { [weak self] in
            defer { completion() }
            guard let self, self.notificationsEnabled, opened, let project, sharedProject(project) else { return }
            if let origin = self.origin {
                self.openWindow(projectPage(project, origin: origin))
            } else {
                self.pendingProject = project
            }
            NSApp.activate()
        }
    }
}

final class AtlasWindow: NSWindowController, NSWindowDelegate, NSToolbarDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate, WKScriptMessageHandler, WKScriptMessageHandlerWithReply {
    private weak var atlas: AtlasApp?
    private let web: WKWebView
    private var origin: URL?
    private let loading = NSTextField(labelWithString: label("Открываем библиотеку…", "Opening library…"))
    private var observations: [NSKeyValueObservation] = []
    private var toolbarItems: [String:NSToolbarItem] = [:]
    private var canvasPage:URL?
    private var panelGeneration=UUID()
    private var libraryMounted=false
    var hasCanvas:Bool { canvasPage != nil }

    init(owner: AtlasApp) {
        self.atlas = owner
        let configuration = WKWebViewConfiguration()
        if isTesting { configuration.websiteDataStore = .nonPersistent() }
        web = WKWebView(frame: .zero, configuration: configuration)
        let win = NSWindow(contentRect: NSRect(x:0,y:0,width:1180,height:790), styleMask:[.titled,.closable,.miniaturizable,.resizable],backing:.buffered,defer:false)
        super.init(window: win)
        win.delegate = self; win.isReleasedWhenClosed = false
        win.minSize = NSSize(width:560,height:380)
        win.title = appName; win.toolbarStyle = .unified
        win.center()
        if !isTesting { win.setFrameAutosaveName("Atlas.Library.Window") }
        let container = NSView()
        win.contentView = container
        for child in [web as NSView,loading] { child.translatesAutoresizingMaskIntoConstraints = false; container.addSubview(child) }
        loading.textColor = .secondaryLabelColor
        NSLayoutConstraint.activate([web.topAnchor.constraint(equalTo:container.topAnchor),web.bottomAnchor.constraint(equalTo:container.bottomAnchor),web.leadingAnchor.constraint(equalTo:container.leadingAnchor),web.trailingAnchor.constraint(equalTo:container.trailingAnchor),loading.centerXAnchor.constraint(equalTo:container.centerXAnchor),loading.centerYAnchor.constraint(equalTo:container.centerYAnchor)])
        web.configuration.userContentController.add(self, name:"atlasAppearance")
        web.configuration.userContentController.add(self, name:"atlasLanguage")
        web.configuration.userContentController.add(self, name:"atlasNotification")
        web.configuration.userContentController.add(self, name:"atlasUpdates")
        web.configuration.userContentController.addScriptMessageHandler(self,contentWorld:.page,name:"atlasPlugins")
        web.configuration.userContentController.add(self, name:"atlasCanvas")
        web.configuration.userContentController.add(self, name:"atlasLibrary")
        if Bundle.main.url(forResource:"atlas.artifacts",withExtension:"atlasplugin") != nil ||
            Bundle.main.url(forResource:"Components",withExtension:"json") != nil {
            web.configuration.userContentController.add(self, name:"atlasArtifacts")
        }
        web.configuration.userContentController.add(self, name:"atlasIssue")
        web.navigationDelegate = self; web.uiDelegate = self; web.allowsBackForwardNavigationGestures = true
        let toolbar = NSToolbar(identifier:"AtlasNavigation")
        toolbar.delegate = self; toolbar.displayMode = .iconOnly; win.toolbar = toolbar
        observations = [web.observe(\.canGoBack,options:[.new]){[weak self] _,_ in self?.updateTools()},web.observe(\.canGoForward,options:[.new]){[weak self] _,_ in self?.updateTools()},web.observe(\.title,options:[.new]){[weak self] view,_ in self?.window?.title = view.title ?? appName}]
        observations.append(web.observe(\.url,options:[.new]) { [weak self] _, _ in self?.pageChanged() })
    }
    required init?(coder: NSCoder) { fatalError() }
    func start(origin: URL,page: URL?) {
        self.origin = origin; web.load(URLRequest(url:page ?? origin.appendingPathComponent("library.html"))); updateTools()
    }
    private func local(_ url: URL) -> Bool {
        guard let origin else { return false }
        return url.scheme==origin.scheme && url.host==origin.host && url.port==origin.port
    }
    private var currentPage: URL? { guard let url=web.url,local(url) else{return nil};return url }
    private func libraryURL(_ page:URL) -> Bool {
        guard page.path=="/index.html",
              let query=URLComponents(url:page,resolvingAgainstBaseURL:false)?.queryItems else{return false}
        return query.contains{$0.name=="library"} && query.first(where:{$0.name=="item"})?.value?.isEmpty != false
    }
    var isLibrary:Bool { currentPage.map(libraryURL) ?? false }
    @MainActor func mountPlugin(_ manager:PluginManager, library:Bool) {
        guard let page=currentPage else{return}
        if library {
            guard !libraryMounted else{return}
            libraryMounted=true
        } else {
            canvasPage=page
        }
        let token=UUID()
        panelGeneration=token
        Task { [weak self] in
            do {
                let plugin=try await manager.panelCode(library:library)
                guard let self, self.panelGeneration==token else{return}
                let loaded=try await self.web.callAsyncJavaScript("""
                if (!document.getElementById(library?'atlasLibraryPanel':'atlasCanvasPanel')) return false;
                window.atlasDropPanel?.();
                const style=document.createElement('style');style.dataset.atlasDesktop='';style.textContent=css;document.head.append(style);
                \(plugin.js)
                const dispose=window.atlasDispose;
                const drop=()=>{
                    window.removeEventListener('atlas-plugin-dispose',drop);
                    window.removeEventListener('pagehide',drop);
                    style.remove();
                    delete window.atlasDropPanel;
                    delete window.atlasReceive;
                    delete window.atlasDispose;
                    dispose?.();
                };
                window.atlasDropPanel=drop;
                window.addEventListener('atlas-plugin-dispose',drop);
                window.addEventListener('pagehide',drop);
                if (library) return typeof window.atlasReceive==='function' && typeof window.atlasDispose==='function';
                return document.documentElement.dataset.canvasPlugin==='ready';
                """,arguments:["css":plugin.css,"library":library],in:nil,contentWorld:.defaultClient)
                if loaded as? Bool != true {
                    throw PluginFailure(message:library ? label("Библиотека не запустилась","Library did not start") : label("Canvas не запустился","Canvas did not start"))
                }
            } catch {
                guard let self,self.panelGeneration==token else{return}
                if library {self.libraryMounted=false}
                self.errorPanel(error.localizedDescription)
            }
        }
    }
    @MainActor func flushLibrary() async throws {
        guard isLibrary else{return}
        let saved=try await web.callAsyncJavaScript("return window.atlasFlushLibrary ? await window.atlasFlushLibrary(true) : true",arguments:[:],in:nil,contentWorld:.page)
        guard saved as? Bool==true else {
            throw PluginFailure(message:label("Не удалось сохранить библиотеку. Изменения отменены.","Could not save Library. Changes cancelled."))
        }
    }
    @MainActor func flushCommands(_ ids:[String]) async throws {
        guard currentPage != nil else { return }
        let done=try await web.callAsyncJavaScript(
            "return window.atlasFlushCommands ? await window.atlasFlushCommands(ids) : true",
            arguments:["ids":ids],in:nil,contentWorld:.page)
        guard done as? Bool == true else {
            throw PluginFailure(message:label("Команда ещё выполняется. Дождитесь ответа и повторите переключение.",
                                              "An action is still running. Wait for it to finish and try again."))
        }
    }
    @MainActor func flushCanvas() async throws {
        guard hasCanvas else{return}
        let saved=try await web.callAsyncJavaScript("return await window.atlasFlushCanvas?.()",arguments:[:],in:nil,contentWorld:.page)
        guard saved as? Bool==true else {
            throw PluginFailure(message:label("Не удалось сохранить холст. Отключение отменено.","Could not save Canvas. Disable cancelled."))
        }
    }
    @MainActor func applyPlugins(_ runtime: PluginRuntime, changed: [String]) async throws {
        guard let page=currentPage else { return }
        let key=isLibrary ? "library":"canvas"
        if runtime.handlers[key] != true || changed.contains("atlas."+key) {
            panelGeneration=UUID()
            libraryMounted=false
            canvasPage=nil
        }
        let result=try await web.callAsyncJavaScript("""
        if (window.atlasApplyPlugins) return await window.atlasApplyPlugins(snapshot,changed);
        if (document.getElementById('open') && !document.getElementById('runtime') && snapshot.handlers[key])
            return 'empty';
        return true;
        """, arguments:["snapshot":runtime.fields,"changed":changed,"key":key],in:nil,contentWorld:.page)
        guard currentPage==page else { return }
        if result as? String=="empty" {
            // A window opened while the package was absent has no document to resume.
            web.load(URLRequest(url:page))
        } else if result as? Bool != true {
            throw PluginFailure(message:label("Не удалось подключить панель. Повторите в менеджере плагинов.",
                                               "Could not mount panel. Retry in Plugins."))
        }
    }
    func openPendingCanvas() {
        web.evaluateJavaScript("!window.atlasApplyPlugins && !!document.getElementById('open')") { [weak self] value,_ in
            if value as? Bool == true,let self,let page=self.currentPage,!self.web.isLoading { self.web.load(URLRequest(url:page)) }
        }
    }
    func selectedScreen() async -> PluginTarget? {
        guard currentPage?.path == "/index.html",
              let fields = try? await web.evaluateJavaScript("window.atlasHost?.pluginTarget?.()") as? [String:Any]
        else { return nil }
        return PluginTarget(fields)
    }
    @discardableResult func openPluginSettings() -> Bool {
        guard currentPage?.path == "/index.html" else {return false}
        web.evaluateJavaScript("!!window.atlasExtensions && window.dispatchEvent(new Event('atlas-plugins-open'))") { [weak self] value, _ in
            guard let self, value as? Bool != true else {return}
            MainActor.assumeIsolated {self.atlas?.managerForProfile()?.show(from:self.window)}
        }
        return true
    }

    func pluginsChanged() {
        guard currentPage?.path == "/index.html" else {return}
        web.evaluateJavaScript("window.dispatchEvent(new Event('atlas-plugins-changed'))")
    }

    @MainActor private func editElement(_ body:[String:Any],manager:PluginManager,window:NSWindow,page:URL) async throws {
        guard let id=body["id"] as? String,let command=body["command"] as? String,
              let screen=body["screen"] as? String,let target=await selectedScreen(),target.screen==screen,
              !target.document.hasPrefix("shared-"),
              let original=try await web.callAsyncJavaScript(
                "return await window.atlasCanvas.pluginDocument(screen,id)",arguments:["screen":screen,"id":id],
                in:nil,contentWorld:.page) as? [String:Any],
              let name=original["name"] as? String,let text=original["text"] as? String,
              let revision=original["revision"] as? NSNumber,revision.int64Value==target.revision else {
          throw PluginFailure(message:"Выберите доступный элемент личной доски.")
        }
        try await manager.editElement(id:id,command:command,window:window,name:name,text:text,revision:target.revision,
          attached:{ [weak self] in self?.currentPage==page && self?.window===window },
          save:{ [weak self] updated in
            guard let self,await self.selectedScreen()==target,
                  try await self.web.callAsyncJavaScript(
                    "return await window.atlasCanvas.savePluginDocument(screen,id,before,updated,revision)",
                    arguments:["screen":screen,"id":id,"before":text,"updated":updated,"revision":revision],
                    in:nil,contentWorld:.page) as? Bool==true else {
              throw PluginFailure(message:"Документ изменился. Исходная правка остаётся в редакторе.")
            }
          })
    }

    func userContentController(_ handler:WKUserContentController,didReceive message:WKScriptMessage,
                               replyHandler:@escaping(Any?,String?)->Void) {
        guard message.name=="atlasPlugins", message.world == .page, message.webView === web,
              message.frameInfo.isMainFrame, message.frameInfo.webView === web,
              let request=message.frameInfo.request.url, local(request),request.path=="/index.html",
              let page=currentPage,page.path==request.path,page.query==request.query,
              let body=message.body as? [String:Any],JSONSerialization.isValidJSONObject(body),
              let data=try? JSONSerialization.data(withJSONObject:body),data.count<=65536,
              let window,let manager=atlas?.managerForProfile() else {
            replyHandler(nil,"Недоступный запрос плагинов.")
            return
        }
        Task { @MainActor [weak self] in
            do {
                guard self?.currentPage==page else {throw CancellationError()}
                if body["action"] as? String=="editElement",let self {
                    try await self.editElement(body,manager:manager,window:window,page:page)
                    replyHandler(["opened":true],nil)
                    return
                }
                let result=try await manager.workspaceRequest(body,window:window,selection:{ [weak self] in
                    guard self?.currentPage==page else {return nil}
                    return await self?.selectedScreen()
                })
                replyHandler(result,nil)
            } catch { replyHandler(["error":error.localizedDescription],nil) }
        }
    }
    private var shareablePage: URL? {
        guard let page = currentPage, page.fragment?.hasPrefix("invite=") != true else { return nil }
        return page
    }
    private func pageChanged() {
        guard let page = currentPage else { return }
        web.allowsBackForwardNavigationGestures = page.path == "/library.html" || libraryURL(page)
        updateTools()
    }
    @objc func home(){
        guard let origin else {return}
        web.evaluateJavaScript("Boolean(window.atlasScope && (window.atlasScope.section('home'), true)) || Boolean(document.getElementById('libraryHome') && (document.getElementById('libraryHome').click(), true))"){ [weak self] value, _ in
            if value as? Bool != true {self?.web.load(URLRequest(url:origin.appendingPathComponent("library.html")))}
        }
    }
    @objc func backward(){web.goBack()}
    @objc func forward(){web.goForward()}
    @objc func inBrowser(){if let url=shareablePage{NSWorkspace.shared.open(url)}}
    @objc func copyLink(){if let url=shareablePage{NSPasteboard.general.clearContents();NSPasteboard.general.setString(url.absoluteString,forType:.string)}}
    @objc func importHTML(){
        guard currentPage != nil else {return}
        if isLibrary && !libraryMounted {atlas?.openFile();return}
        let panel=NSOpenPanel();panel.allowedContentTypes=[.html];panel.allowsMultipleSelection=true
        panel.title=label("Импортировать HTML", "Import HTML")
        panel.prompt=label("Импортировать", "Import")
        guard let window else{return}
        panel.beginSheetModal(for:window){[weak self] response in
            guard response == .OK,let self else{return}
            do{
                let files=try panel.urls.map { ["name":$0.lastPathComponent,"text":try String(contentsOf:$0,encoding:.utf8)] }
                let publicImport="""
                const list=files.map(f=>new File([f.text],f.name,{type:'text/html'}));
                if(document.body.classList.contains('library')) await window.atlasImportIntoLibrary(list);
                else await importFiles(list);
                """
                self.web.callAsyncJavaScript(publicImport,arguments:["files":files],in:nil,in:.page){ result in
                    if case let .failure(err)=result {self.errorPanel(err.localizedDescription)}
                }
            }catch{self.errorPanel(error.localizedDescription)}
        }
    }
    private func errorPanel(_ text:String){
        guard let window else{return};let a=NSAlert();a.messageText=appName;a.informativeText=text;a.addButton(withTitle:label("ОК", "OK"));a.beginSheetModal(for:window)
    }
    private func updateTools(){
        toolbarItems["back"]?.isEnabled=web.canGoBack;toolbarItems["forward"]?.isEnabled=web.canGoForward
        for id in ["library","import"]{toolbarItems[id]?.isEnabled=origin != nil}
        for id in ["browser","copy"]{toolbarItems[id]?.isEnabled=shareablePage != nil}
    }
    func toolbarAllowedItemIdentifiers(_ toolbar:NSToolbar)->[NSToolbarItem.Identifier]{toolbarDefaultItemIdentifiers(toolbar)}
    func toolbarDefaultItemIdentifiers(_ toolbar:NSToolbar)->[NSToolbarItem.Identifier]{[.init("back"),.init("forward"),.init("library"),.flexibleSpace,.init("import"),.init("browser"),.init("copy")]}
    func toolbar(_ toolbar:NSToolbar,itemForItemIdentifier id:NSToolbarItem.Identifier,willBeInsertedIntoToolbar flag:Bool)->NSToolbarItem?{
        let item = NSToolbarItem(itemIdentifier: id)
        guard configure(item) else { return nil }
        toolbarItems[id.rawValue] = item
        updateTools()
        return item
    }
    func languageChanged() {
        for item in toolbarItems.values { _ = configure(item) }
        loading.stringValue = label("Открываем библиотеку…", "Opening library…")
        window?.title = web.title ?? appName
    }
    private func configure(_ item: NSToolbarItem) -> Bool {
        let commands:[String:(String,String,Selector)] = [
            "back":(label("Назад", "Back"),"chevron.left",#selector(backward)), "forward":(label("Вперёд", "Forward"),"chevron.right",#selector(forward)),
            "library":(label("Библиотека", "Library"),"square.grid.2x2",#selector(home)), "import":(label("Импортировать HTML", "Import HTML"),"square.and.arrow.down",#selector(importHTML)),
            "browser":(label("Открыть в браузере", "Open in Browser"),"safari",#selector(inBrowser)), "copy":(label("Скопировать ссылку", "Copy Link"),"link",#selector(copyLink))]
        guard let cmd = commands[item.itemIdentifier.rawValue] else { return false }
        item.label = cmd.0; item.toolTip = cmd.0
        item.image=NSImage(systemSymbolName:cmd.1,accessibilityDescription:cmd.0);item.target=self;item.action=cmd.2;item.autovalidates=false
        return true
    }
    private var pendingUpdates = false
    func updateState(_ state: [String: Any], open: Bool = false) {
        guard currentPage != nil, !web.isLoading else {
            if open { pendingUpdates = true }
            return
        }
        let present = open || pendingUpdates
        pendingUpdates = false
        web.callAsyncJavaScript("""
        window.dispatchEvent(new CustomEvent('atlas-update', {detail: state}));
        if (present) window.dispatchEvent(new Event('atlas-update-open'));
        """, arguments: ["state":state, "present":present], in:nil, in:.page, completionHandler:nil)
    }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, let url = message.frameInfo.request.url, local(url) else { return }
        if message.name == "atlasIssue", let fields = message.body as? [String:String] {
            guard !isTesting, let title = fields["title"], let body = fields["body"],
                  !title.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty, title.utf16.count <= 140,
                  title.range(of:#"(?i)[@<>/\\\p{Cc}\p{Cf}]|(?:gh[pousr]_|github_pat_|sk-|Bearer\s)\S{8}|(?:token|secret|password|api[_-]?key)\s*[=:]|\b(?:\d{1,3}\.){3}\d{1,3}\b"#, options:.regularExpression) == nil,
                  body.utf8.count <= 256,
                  body.range(of:#"\AAtlas (?:dev|\d+\.\d+\.\d+) \| (?:macOS [\d.]+|[a-z0-9]+) \| [a-z0-9_]+(?:\n[a-z]+\.[a-z_-]+ · [a-zA-Z_]+)?\z"#, options:.regularExpression) != nil,
                  var draft = URLComponents(string: "https://github.com/washka20-atlas/atlas/issues/new") else { return }
            draft.queryItems = [URLQueryItem(name:"template", value:"bug-macos.md"),
                                URLQueryItem(name:"title", value:title), URLQueryItem(name:"body", value:body)]
            draft.percentEncodedQuery = draft.percentEncodedQuery?.replacingOccurrences(of:"+", with:"%2B")
            if let url = draft.url, !NSWorkspace.shared.open(url) {
                atlas?.diagnostic("open", "unavailable")
                errorPanel(label("Не удалось открыть GitHub.", "Couldn’t open GitHub."))
            }
            return
        }
        if message.name == "atlasUpdates", let action = message.body as? String {
            atlas?.updateAction(action, from: self)
            return
        }
        if message.name=="atlasLibrary",let action=message.body as? String,libraryURL(url),isLibrary {
            MainActor.assumeIsolated {atlas?.requestLibrary(self,action:action)}
            return
        }
        if message.name=="atlasCanvas",let action=message.body as? String,["mount","enable","plugins"].contains(action),
           let page=currentPage, page.path==url.path,
           !libraryURL(page), !libraryURL(url) {
            MainActor.assumeIsolated {
                if action=="plugins" { atlas?.requestLibrary(self,action:action) }
                else { atlas?.requestCanvas(self,enable:action=="enable") }
            }
            return
        }
        if message.name=="atlasArtifacts",libraryURL(url),isLibrary,
           let id=message.body as? String,
           !id.isEmpty,id.utf8.count<=4096,!id.hasPrefix("shared-") {
            atlas?.openArtifact(id)
            return
        }
        if message.name == "atlasNotification", let body = message.body as? [String: String],
           body.count == (body["preview"] == nil ? 2 : 3), let id = body["id"], let project = body["projectID"] {
            atlas?.notify(id: id, projectID: project, preview: body["preview"])
            return
        }
        if message.name == "atlasLanguage", let body = message.body as? [String: String],
           let mode = body["mode"], let lang = body["lang"] {
            atlas?.setLanguage(mode: mode, lang: lang)
            return
        }
        guard message.name == "atlasAppearance", let mode = message.body as? String else { return }
        switch mode {
        case "light": window?.appearance = NSAppearance(named: .aqua)
        case "dark": window?.appearance = NSAppearance(named: .darkAqua)
        case "system": window?.appearance = nil
        default: return
        }
        atlas?.applyIcon(mode)
    }
    private var closing=false
    @MainActor func finishWrites() async -> Bool {
        do {
            try await flushCanvas()
            try await flushLibrary()
            return true
        } catch {
            errorPanel(error.localizedDescription)
            return false
        }
    }

    func windowShouldClose(_ sender:NSWindow)->Bool {
        guard !closing,atlas?.canClose(sender) != false else {return false}
        guard hasCanvas || isLibrary else {return true}
        closing=true
        Task { @MainActor in
            defer {closing=false}
            if await finishWrites(),atlas?.canClose(sender) != false { sender.close() }
        }
        return false
    }
    func windowWillClose(_ notification:Notification){
        panelGeneration=UUID()
        web.configuration.userContentController.removeScriptMessageHandler(forName:"atlasLibrary")
        web.configuration.userContentController.removeScriptMessageHandler(forName:"atlasCanvas")
        web.configuration.userContentController.removeScriptMessageHandler(forName:"atlasAppearance")
        web.configuration.userContentController.removeScriptMessageHandler(forName:"atlasLanguage")
        web.configuration.userContentController.removeScriptMessageHandler(forName:"atlasNotification")
        web.configuration.userContentController.removeScriptMessageHandler(forName:"atlasUpdates")
        web.configuration.userContentController.removeScriptMessageHandler(forName:"atlasPlugins",contentWorld:.page)
        web.configuration.userContentController.removeScriptMessageHandler(forName:"atlasArtifacts")
        web.configuration.userContentController.removeScriptMessageHandler(forName:"atlasIssue")
        observations.removeAll();atlas?.closed(self)
    }
    func webView(_ webView:WKWebView,didCommit navigation:WKNavigation!){
        panelGeneration=UUID()
        libraryMounted=false
        canvasPage=nil
    }
    func webView(_ webView:WKWebView,didFinish navigation:WKNavigation!){
        loading.isHidden=true;updateTools()
        MainActor.assumeIsolated { atlas?.updatePlugins(in:self) }
        atlas?.updateAction("state", from:self)
    }
    func webView(_ webView:WKWebView,didFailProvisionalNavigation navigation:WKNavigation!,withError error:Error){
        if (error as NSError).code != NSURLErrorCancelled {atlas?.diagnostic("navigate", "network");loading.stringValue=label("Не удалось загрузить библиотеку", "Couldn’t load the library");loading.isHidden=false}
    }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        atlas?.diagnostic("window", "exit")
    }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        if (error as NSError).code != NSURLErrorCancelled { atlas?.diagnostic("load", "network") }
    }
    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        if (error as NSError).code != NSURLErrorCancelled { atlas?.diagnostic("download", "io") }
    }
    func webView(_ webView:WKWebView,decidePolicyFor action:WKNavigationAction,decisionHandler:@escaping(WKNavigationActionPolicy)->Void){
        guard let url=action.request.url else{decisionHandler(.cancel);return}
        if action.shouldPerformDownload && (local(url)||url.scheme=="blob"){decisionHandler(.download);return}
        if action.targetFrame?.isMainFrame==false {
            decisionHandler((local(url)||["about","data","blob"].contains(url.scheme ?? "")) ? .allow:.cancel);return
        }
        decisionHandler(local(url) ? .allow:.cancel)
    }
    func webView(_ webView:WKWebView,createWebViewWith configuration:WKWebViewConfiguration,for action:WKNavigationAction,windowFeatures:WKWindowFeatures)->WKWebView?{
        if action.sourceFrame.isMainFrame,action.targetFrame==nil,let u=action.request.url,local(u){atlas?.openWindow(u)};return nil
    }
    func webView(_ webView:WKWebView,runOpenPanelWith parameters:WKOpenPanelParameters,initiatedByFrame frame:WKFrameInfo,completionHandler:@escaping([URL]?)->Void){
        guard frame.isMainFrame,let window else{completionHandler(nil);return}
        let panel=NSOpenPanel();panel.allowsMultipleSelection=parameters.allowsMultipleSelection
        panel.canChooseDirectories=parameters.allowsDirectories;panel.canChooseFiles = !parameters.allowsDirectories
        panel.prompt=label("Открыть", "Open")
        panel.beginSheetModal(for:window){response in completionHandler(response == .OK ? panel.urls:nil)}
    }
    func webView(_ webView:WKWebView,runJavaScriptConfirmPanelWithMessage message:String,initiatedByFrame frame:WKFrameInfo,completionHandler:@escaping(Bool)->Void){
        guard frame.isMainFrame,let window else{completionHandler(false);return}
        let a=NSAlert();a.messageText=appName;a.informativeText=message;a.addButton(withTitle:label("Продолжить", "Continue"));a.addButton(withTitle:label("Отмена", "Cancel"))
        a.beginSheetModal(for:window){completionHandler($0 == .alertFirstButtonReturn)}
    }
    func webView(_ webView:WKWebView,navigationAction:WKNavigationAction,didBecome download:WKDownload){download.delegate=self}
    func download(_ download:WKDownload,decideDestinationUsing response:URLResponse,suggestedFilename:String,completionHandler:@escaping(URL?)->Void){
        guard let window else{completionHandler(nil);return}
        let save=NSSavePanel();save.nameFieldStringValue=(suggestedFilename as NSString).lastPathComponent
        save.prompt=label("Сохранить", "Save")
        save.beginSheetModal(for:window){r in completionHandler(r == .OK ? save.url:nil)}
    }
}


AtlasApp.launch()
