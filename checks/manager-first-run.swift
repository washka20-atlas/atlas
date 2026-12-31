import AppKit

// The fixture is a signed plugins-v1 directory. Only the HTTP transport is replaced.
private final class Feed: URLProtocol {
  static var offline = true
  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func stopLoading() {}
  override func startLoading() {
    let url = request.url!
    precondition(url.deletingLastPathComponent().absoluteString == "https://github.com/washka20-atlas/atlas/releases/download/plugins-v1/")
    let source = URL(fileURLWithPath: CommandLine.arguments[2]).appendingPathComponent(url.lastPathComponent)
    guard !Self.offline, let data = try? Data(contentsOf: source) else {
      client?.urlProtocol(self, didFailWithError: URLError(.notConnectedToInternet))
      return
    }
    let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil,
                                   headerFields: ["Content-Length": String(data.count)])!
    client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: data)
    client?.urlProtocolDidFinishLoading(self)
  }
}

@main @MainActor
struct ManagerFirstRun {
  static func views(_ view: NSView) -> [NSView] { [view] + view.subviews.flatMap(views) }

  static func main() throws {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    app.finishLaunching()
    let state = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: state, withIntermediateDirectories: false)
    defer { try? FileManager.default.removeItem(at: state) }
    let manager = PluginManager(binaries: URL(fileURLWithPath: CommandLine.arguments[1]), state: state, label: { ru, _ in ru })
    manager.usesDownloads = true
    manager.downloads.configuration.protocolClasses = [Feed.self]
    var components = false, fail = true, boards = 0, library = false, windows = false, canvases = 0
    var cleaned: [Set<String>] = []
    manager.componentInfo = { ids in !components && !ids.isEmpty ? "Для документов нужно скачать ещё 22 МБ." : "" }
    manager.downloadBytes = { ids in !components && !ids.isEmpty ? 22_000_000 : 0 }
    manager.hasComponents = { components }
    manager.ensureComponents = { _ in
      components = true
      if fail { throw URLError(.networkConnectionLost) }
    }
    manager.pruneComponents = { ids in
      cleaned.append(ids)
      components = !ids.isEmpty
    }
    manager.createBoard = { boards += 1 }
    manager.openWorkspace = { canvases += 1 }
    manager.hasWindows = { windows }
    manager.setLibrary = { library = $0 }
    manager.openHome = { library = true }
    manager.libraryEnabled = { library }
    let content = manager.window!.contentView!
    func controls() -> [NSControl] { views(content).compactMap { $0 as? NSControl }.filter { !$0.isHiddenOrHasHiddenAncestor } }
    func control(_ id: String) -> NSControl? { controls().first { $0.identifier?.rawValue == id } }
    func links() -> [NSButton] { controls().compactMap { $0 as? NSButton }.filter { $0.title == "Скачать…" } }
    func toggles() -> [NSSwitch] { controls().compactMap { $0 as? NSSwitch } }
    func item(_ title: String, _ id: String? = nil) -> NSMenuItem {
      let menus = controls().compactMap { $0 as? NSPopUpButton }.flatMap { $0.itemArray }
      return menus.first { $0.title == title && (id == nil || $0.representedObject as? String == id) }!
    }
    func idle() {
      let deadline = Date().addingTimeInterval(35)
      while manager.busy || manager.checking {
        precondition(Date() < deadline)
        RunLoop.current.run(until: Date().addingTimeInterval(0.02))
      }
      content.layoutSubtreeIfNeeded()
    }
    func action(_ sender: Any) {
      if let menu = sender as? NSMenuItem {
        precondition(app.sendAction(menu.action!, to: menu.target, from: menu))
      } else {
        let control = sender as! NSControl
        precondition(control.isEnabled)
        precondition(app.sendAction(control.action!, to: control.target, from: control))
      }
      idle()
    }
    func answer(_ title: String, erase: Bool = false, expecting: String? = nil) {
      let timer = Timer(timeInterval: 0.06, repeats: true) { t in
        MainActor.assumeIsolated {
          guard let view = app.modalWindow?.contentView else { return }
          let all = views(view)
          if let expecting {
            precondition(all.compactMap { $0 as? NSTextField }.contains { $0.stringValue.contains(expecting) })
          }
          let buttons = all.compactMap { $0 as? NSButton }
          if erase {
            let option = buttons.first { $0.identifier?.rawValue == "atlas.erasePreferences" }!
            precondition(option.state == .off)
            option.state = .on
          }
          t.invalidate()
          buttons.first { $0.title == title }!.performClick(nil)
        }
      }
      RunLoop.current.add(timer, forMode: .modalPanel)
    }
    func snap(_ name: String) throws {
      guard CommandLine.arguments.count > 3 else { return }
      let frame = content.superview ?? content
      let bitmap = frame.bitmapImageRepForCachingDisplay(in: frame.bounds)!
      frame.cacheDisplay(in: frame.bounds, to: bitmap)
      let png = bitmap.representation(using: .png, properties: [:])!
      try png.write(to: URL(fileURLWithPath: CommandLine.arguments[3]).appendingPathComponent(name + ".png"))
    }

    manager.showFirstRun()
    idle()
    precondition(control("atlas.retry") != nil && !components)
    Feed.offline = false
    action(control("atlas.retry")!)
    precondition(control("atlas.createBoard")?.isEnabled == true && control("atlas.openHTML")?.isEnabled == true)
    try snap("welcome")
    manager.window!.setFrame(NSRect(x: 0, y: 0, width: 710, height: 420), display: true)
    idle()
    try snap("welcome-small")
    action(control("atlas.allPlugins")!)
    precondition(links().count == 13 && toggles().isEmpty)
    try snap("manager")
    let filters = controls().compactMap { $0 as? NSPopUpButton }.first { $0.itemTitles.contains("Доступны") }!
    filters.selectItem(withTitle: "Доступны")
    action(filters)
    precondition(links().count == 13)
    let search = controls().compactMap { $0 as? NSSearchField }.first!
    search.stringValue = "document.read"
    manager.controlTextDidChange(Notification(name: NSControl.textDidChangeNotification))
    precondition(links().map { $0.identifier!.rawValue } == ["atlas.artifacts"])
    print("PASS offline retry, all 13 signed offers, Available, permission search")
    action(item("Начальный экран"))
    action(control("atlas.createBoard")!)
    precondition(boards == 0 && !components && cleaned.last == [])
    let remaining = try FileManager.default.contentsOfDirectory(atPath: state.appendingPathComponent("PluginDownloads").path)
    precondition(!remaining.contains { $0.contains(".atlasplugin") })
    fail = false
    action(control("atlas.retry")!)
    precondition(boards == 1 && components && toggles().map { $0.identifier?.rawValue } == ["atlas.canvas"])
    precondition(toggles().allSatisfy { $0.state == .on })
    action(item("Выключить все"))
    precondition(toggles().allSatisfy { $0.state == .off })
    action(control("atlas.undo")!)
    precondition(toggles().allSatisfy { $0.state == .on })
    windows = true
    action(item("Удалить все…"))
    precondition(toggles().count == 1 && components)
    windows = false
    answer("Отмена")
    action(item("Удалить все…"))
    precondition(toggles().count == 1)
    answer("Удалить все", erase: true)
    action(item("Удалить все…"))
    precondition(!components && cleaned.last == [])
    print("PASS interrupted component install, cleanup, board handoff, disable, undo, open-window guard, cancel and remove")
    manager.show(from: nil)
    idle()
    components = true
    manager.show(from: nil)
    idle()
    answer("Удалить все")
    action(item("Удалить все…"))
    precondition(!components && cleaned.last == [])
    answer("Только скачать", expecting: "22 МБ")
    action(control("atlas.artifacts")!)
    precondition((control("atlas.artifacts") as? NSSwitch)?.state == .off)
    answer("Установить и включить")
    action(control("atlas.tasks")!)
    precondition((control("atlas.tasks") as? NSSwitch)?.state == .on)
    answer("Удалить пакет")
    action(item("Удалить пакет…", "atlas.tasks"))
    precondition(cleaned.last == ["atlas.artifacts"] && components)
    components = false
    manager.showFirstRun()
    idle()
    try snap("restore")
    action(control("atlas.restoreComponents")!)
    precondition(components && !library && (control("atlas.artifacts") as? NSSwitch)?.state == .off)
    answer("Удалить все")
    action(item("Удалить все…"))
    print("PASS disabled install, enabled install, removal keeps disabled dependencies, repair")
    manager.show(from: nil)
    idle()
    answer("Отмена")
    manager.openArtifacts()
    idle()
    precondition(!components && manager.artifacts == nil)
    answer("Скачать и открыть", expecting: "22 МБ")
    manager.openArtifacts()
    idle()
    precondition(components && manager.artifacts?.window?.isVisible == true && !library)
    action(item("Удалить все…"))
    precondition(manager.artifacts != nil && components)
    manager.artifacts?.close()
    idle()
    answer("Удалить все")
    action(item("Удалить все…"))
    answer("Скачать и открыть")
    manager.openCanvas()
    idle()
    precondition(canvases == 1 && components && !library)
    manager.openCanvas()
    idle()
    precondition(canvases == 2)
    answer("Удалить все")
    action(item("Удалить все…"))
    print("PASS direct menu open, cancel, document window guard, standalone HTML and repeated Canvas")
    answer("Подключить")
    action(item("Только библиотека"))
    precondition(library && toggles().count == 1 && toggles().first?.state == .on)
    components = false
    library = false
    manager.showFirstRun()
    idle()
    try snap("restore-active")
    action(control("atlas.restoreComponents")!)
    precondition(library && components)
    answer("Удалить все")
    action(item("Удалить все…"))
    manager.show(from: nil)
    idle()
    answer("Подключить")
    action(item("Все плагины"))
    precondition(toggles().count == 13 && toggles().allSatisfy { $0.state == .on })
    action(item("Только библиотека"))
    precondition(toggles().filter { $0.state == .on }.map { $0.identifier?.rawValue } == ["atlas.library"])
    action(control("atlas.undo")!)
    precondition(toggles().allSatisfy { $0.state == .on })
    let list = toggles().first!.enclosingScrollView!
    list.contentView.scroll(to: NSPoint(x: 0, y: 145))
    for id in ["atlas.team", "atlas.tools"] {
      let toggle = control(id) as! NSSwitch
      toggle.state = .off
      precondition(app.sendAction(toggle.action!, to: toggle.target, from: toggle))
    }
    idle()
    precondition(toggles().filter { $0.state == .off }.count == 2)
    precondition(abs(list.contentView.bounds.origin.y - 145) < 1)
    manager.window?.makeFirstResponder(search)
    search.stringValue = "atlas.canvas"
    manager.controlTextDidChange(Notification(name: NSControl.textDidChangeNotification))
    let canvas = control("atlas.canvas") as! NSSwitch
    canvas.state = .off
    action(canvas)
    precondition(search.stringValue == "atlas.canvas" && toggles().count == 1)
    precondition(manager.window?.firstResponder === search.currentEditor())
    print("PASS clean presets, migration resume, quick toggles, scroll and search focus")

    let guest: Set<String> = ["atlas.library", "atlas.team"]
    var installs: [Set<String>] = [], opens: [Int] = [], changes: [Set<String>] = []
    let originalInstall = manager.ensureComponents
    manager.ensureComponents = { ids in installs.append(ids); try await originalInstall(ids) }
    manager.applyPlugins = { changes.append(Set($0)) }
    manager.showFirstRun()
    answer("Отмена", expecting: "командную работу")
    manager.enableHome(invitation: true) { opens.append(0) }
    idle()
    precondition(opens.isEmpty && installs.isEmpty && (control("atlas.team") as? NSSwitch)?.state == .off)
    let disabled = Set(toggles().filter { $0.state == .off }.compactMap { $0.identifier?.rawValue })
    answer("Продолжить")
    manager.enableHome(invitation: true) { opens.append(1) }
    idle()
    precondition(opens == [1] && installs.isEmpty && changes.last == ["atlas.team"])
    precondition(Set(toggles().filter { $0.state == .off }.compactMap { $0.identifier?.rawValue }) == disabled.subtracting(["atlas.team"]))
    components = false
    answer("Продолжить", expecting: "22 МБ")
    manager.enableHome(invitation: true) { opens.append(2) }
    idle()
    precondition(opens == [1,2] && installs == [guest] && changes.last == guest)
    answer("Удалить все")
    action(item("Удалить все…"))
    library = false
    fail = true
    manager.showFirstRun()
    answer("Продолжить")
    manager.enableHome(invitation: true) { opens.append(3) }
    idle()
    precondition(opens == [1,2] && !components && control("atlas.retry") != nil)
    fail = false
    answer("Продолжить")
    action(control("atlas.retry")!)
    precondition(opens == [1,2,3] && installs.last == guest)
    manager.showFirstRun()
    manager.enableHome(invitation: true) { opens.append(4) }
    manager.enableHome(invitation: true) { opens.append(5) }
    idle()
    precondition(opens == [1,2,3,4,5] && toggles().count == 2 && toggles().allSatisfy { $0.state == .on })
    precondition(Set(toggles().compactMap { $0.identifier?.rawValue }) == guest)
    manager.close()
    print("PASS invitation queue, cancel, existing library, repair, retry and minimal signed guest packages")
  }
}
