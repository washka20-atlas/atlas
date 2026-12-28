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
    private var pendingLinks: [URL] = []
    private var pendingProject: String?
    private var recentEvents: [String] = []
    private let notificationKey = "AtlasNotificationsEnabled"
    private var notificationsEnabled: Bool {
        !isTesting && UserDefaults.standard.bool(forKey: notificationKey)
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
              let file = Bundle.main.resourceURL?.appendingPathComponent("ROOT/ui/atlas-\(variant).png"),
              let image = NSImage(contentsOf: file) else { return }
        NSApp.applicationIconImage = image
        iconVariant = variant
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        applyIcon("system")
        buildMenu()
        updates.changed = { [weak self] in self?.publishUpdates() }
        updates.start()
        newWindow()
        startService()
    }

    @objc func newWindow() { openWindow(nil) }

    func application(_ application: NSApplication, open urls: [URL]) {
        guard let origin else {
            pendingLinks.append(contentsOf: urls.prefix(16))
            return
        }
        for url in urls {
            if let target = atlasLink(url, origin: origin) { openWindow(target) }
        }
    }

    func openWindow(_ url: URL?) {
        let controller = AtlasWindow(owner: self)
        windows.append(controller)
        controller.showWindow(nil)
        if let origin { controller.start(origin: origin, page: url) }
    }

    func closed(_ controller: AtlasWindow) {
        windows.removeAll { $0 === controller }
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

    private func startService() {
        let files = FileManager.default
        guard let binaries = Bundle.main.executableURL?.deletingLastPathComponent(),
              let root = Bundle.main.resourceURL?.appendingPathComponent("ROOT"),
              files.isExecutableFile(atPath: binaries.appendingPathComponent("atlas-host").path),
              files.isExecutableFile(atPath: binaries.appendingPathComponent("atlas-sync").path),
              files.isExecutableFile(atPath: binaries.appendingPathComponent("atlas-internet").path)
        else { showFailure(label("В приложении отсутствуют встроенные службы. Проверьте комплект.", "The built-in services are missing. Check the app bundle.")); return }
        let standardState = files.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("AtlasCanvas")
        let state: URL
        if isTesting {
            guard let path = environment["ATLAS_STATE_DIR"], path.hasPrefix("/"), path != "/",
                  URL(fileURLWithPath: path).resolvingSymlinksInPath().path != standardState.resolvingSymlinksInPath().path
            else {
                showFailure(label("Для проверки нужна отдельная папка библиотеки.", "Tests require a separate library folder.")); return
            }
            state = URL(fileURLWithPath: path, isDirectory: true)
        } else {
            state = standardState
        }
        let child = Process(), input = Pipe(), output = Pipe()
        child.executableURL = binaries.appendingPathComponent("atlas-host")
        child.arguments = ["--root", root.path, "--state", state.path] + (isTesting ? ["--port", "0"] : [])
        var env = environment
        env["PATH"] = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
        env["ATLAS_RELAY_BINARY"] = binaries.appendingPathComponent("atlas-sync").path
        env["ATLAS_INTERNET_BINARY"] = binaries.appendingPathComponent("atlas-internet").path
        child.environment = env
        child.currentDirectoryURL = root
        child.standardInput = input
        child.standardOutput = output
        child.terminationHandler = { [weak self] task in
            DispatchQueue.main.async {
                guard let self, self.service === task, !self.stopping else { return }
                self.service = nil; self.origin = nil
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
                guard self.service === child, !self.stopping else { return }
                self.origin = url
                if let (action, line) = self.pendingFailure {
                    self.pendingFailure = nil
                    self.diagnostic(action, action == "subprocess" ? "exit" : "unavailable", line: line)
                }
                var pages = self.pendingLinks.compactMap { atlasLink($0, origin: url) }
                self.pendingLinks.removeAll()
                if let project = self.pendingProject, let page = projectPage(project, origin: url) {
                    pages.append(page)
                    self.pendingProject = nil
                }
                for window in self.windows {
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
        alert.addButton(withTitle: label("Повторить", "Try Again")); alert.addButton(withTitle: label("Выйти", "Quit"))
        if alert.runModal() == .alertFirstButtonReturn { startService() }
        else { NSApp.terminate(nil) }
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
    }
    func updateAction(_ action: String, from window: AtlasWindow) {
        if action == "state" {
            window.updateState(updates.state(language))
        } else {
            updates.handle(action)
        }
    }
    @objc private func showUpdates(_ sender: NSMenuItem) {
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
        let check = app.addItem(withTitle: label("Проверить обновления…", "Check for Updates…"), action: #selector(showUpdates(_:)), keyEquivalent: "")
        check.target = self; check.tag = 1
        app.addItem(withTitle:label("Что нового", "What’s New"), action:#selector(showUpdates(_:)), keyEquivalent: "").target = self
        app.addItem(.separator())
        app.addItem(withTitle: label("Скрыть Атлас", "Hide Atlas"), action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        app.addItem(withTitle: label("Выйти из Атласа", "Quit Atlas"), action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        let file = submenu(label("Файл", "File"))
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
        window.addItem(withTitle: notifyTitle, action: #selector(toggleNotifications), keyEquivalent: "").target = self
        NSApp.mainMenu = bar
    }

    @objc private func toggleNotifications() {
        guard !isTesting else { return }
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

final class AtlasWindow: NSWindowController, NSWindowDelegate, NSToolbarDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate, WKScriptMessageHandler {
    private weak var atlas: AtlasApp?
    private let web: WKWebView
    private var origin: URL?
    private let loading = NSTextField(labelWithString: label("Открываем библиотеку…", "Opening library…"))
    private var observations: [NSKeyValueObservation] = []
    private var toolbarItems: [String:NSToolbarItem] = [:]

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
    private var shareablePage: URL? {
        guard let page = currentPage, page.fragment?.hasPrefix("invite=") != true else { return nil }
        return page
    }
    private func pageChanged() {
        guard let page = currentPage else { return }
        let query = URLComponents(url: page, resolvingAgainstBaseURL: false)?.queryItems ?? []
        web.allowsBackForwardNavigationGestures = page.path == "/library.html" || query.contains { $0.name == "library" }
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
        if message.name == "atlasIssue", let body = message.body as? String {
            guard !isTesting, body.utf8.count <= 1600, body.hasPrefix("## Steps to reproduce\n"),
                  var draft = URLComponents(string: "https://github.com/washka20/atlas/issues/new") else { return }
            draft.queryItems = [URLQueryItem(name:"body", value:body)]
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
    func windowWillClose(_ notification:Notification){
        web.configuration.userContentController.removeScriptMessageHandler(forName:"atlasAppearance")
        web.configuration.userContentController.removeScriptMessageHandler(forName:"atlasLanguage")
        web.configuration.userContentController.removeScriptMessageHandler(forName:"atlasNotification")
        web.configuration.userContentController.removeScriptMessageHandler(forName:"atlasUpdates")
        web.configuration.userContentController.removeScriptMessageHandler(forName:"atlasIssue")
        observations.removeAll();atlas?.closed(self)
    }
    func webView(_ webView:WKWebView,didFinish navigation:WKNavigation!){
        loading.isHidden=true;updateTools()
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
