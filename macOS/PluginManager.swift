import AppKit
import UniformTypeIdentifiers

private final class PluginListClip: NSClipView {
  override var isFlipped: Bool { true }
}

@MainActor
final class PluginManager: NSWindowController, NSSearchFieldDelegate, NSWindowDelegate {
  private let host: PluginHost
  private let state: URL
  private let label: (String, String) -> String
  private let bundledHost: Bool
  private let librarySize: Int64
  var downloads: PluginDownloads
  var usesDownloads = false
  var componentInfo: (Set<String>) -> String = { _ in "" }
  var downloadBytes: (Set<String>) -> Int64 = { _ in 0 }
  var hasComponents: () -> Bool = { false }
  var ensureComponents: (Set<String>) async throws -> Void = { _ in }
  var pruneComponents: (Set<String>) async throws -> Void = { _ in }
  private var installedIDs: Set<String> { Set(catalog.plugins.filter(\.installed).map(\.manifest.id)) }
  var libraryEnabled: () -> Bool = { false }
  var setLibrary: (Bool) -> Void = { _ in }
  var startBackground: () -> Void = {}
  var recover: () -> Void = {}
  var selectedScreen: (@MainActor () async -> PluginTarget?)?
  private var catalog = PluginCatalog(plugins: [], errors: [], sandbox: false, retained: [])
  private var panels: [String: PluginPanel] = [:]
  private var bridge: PluginBridge?
  private var editors:[String:LocalPluginView]=[:]
  private var candidate:(String,URL,LocalPlugin,Bool)?
  private var watching=[String:LocalFolderWatch]()
  private var localNotice=""
  var workspaceChanged:()->Void = {}
  var sdkHost:()->URL? = {Bundle.main.url(forResource:"AtlasPluginHost",withExtension:"js")}
  private(set) var artifacts: ArtifactWindow?
  var openBoard: ((String) -> Void)?
  var createBoard: () -> Void = {}
  var openWorkspace: () -> Void = {}
  var resumeCanvas: () -> Void = {}
  var openHome: () -> Void = {}
  var flushLibraries: () async throws -> Void = {}
  var flushCommands: ([String]) async throws -> Void = { _ in }
  var hasWindows: () -> Bool = { false }
  var checkServices: ([String]) async throws -> Void = { _ in }
  var applyPlugins: ([String]) async throws -> Void = { _ in }
  private var pendingChanges = Set<String>()
  private var needsCleanup = false
  private var retryScheduled=false
  private var retryCount=0
  private var activeServices: Set<String> {
    Set(catalog.plugins.filter { $0.enabled && $0.manifest.panel == "service" }.map { $0.manifest.id })
  }
  private var artifactsEnabled: Bool {
    catalog.plugins.contains { $0.manifest.id == "atlas.artifacts" && $0.enabled }
  }
  private var loadedCatalog = false
  private var enabledPackages: [String:String] {
    Dictionary(uniqueKeysWithValues:catalog.plugins.filter(\.enabled).map{ ($0.manifest.id,$0.hash) })
  }
  var canvasCount: () -> Int = { 0 }
  var flushCanvases: () async throws -> Void = {}
  private var canvasEnabled: Bool {
    catalog.plugins.contains { $0.manifest.id == "atlas.canvas" && $0.enabled }
  }
  private let scroll = NSScrollView()
  private var feedTask: Task<Void, Never>?
  var checking: Bool { feedTask != nil }
  private var checkedAtLaunch = false
  private var feedNotice = ""
  private var feedFailed = false
  private let checkButton = NSButton()
  private lazy var refreshButton = button(label("Обновить", "Refresh"), #selector(refresh))
  private let search = NSSearchField()
  private let filters = NSPopUpButton()
  private let presets = NSPopUpButton()
  private let more = NSPopUpButton(frame: .zero, pullsDown: true)
  private var sections: [NSView] = []
  private let welcome = NSView()
  private let startOptions=NSPopUpButton()
  private let kitDetail=NSTextField(wrappingLabelWithString:"")
  private lazy var startKitButton=button(label("Подключить набор","Use this set"),#selector(startKit),id:"atlas.startKit")
  private struct Starter {
    let name:String
    let modules, sections:[String]
    var moduleIDs:Set<String> { Set(modules.map{"atlas."+$0}) }
  }
  private lazy var starters:[Starter]=[
    Starter(name:label("Командная работа","Team"),modules:["library","canvas","artifacts","discussions","tasks","notifications","team"],sections:["projects","inbox","boards","screens"]),
    Starter(name:label("Дизайн","Design"),modules:["library","canvas","artifacts"],sections:["projects","boards","screens"]),
    Starter(name:label("Личное","Personal"),modules:["library","tasks"],sections:["projects"])
  ]
  private var chosenKit:Starter? {
    let index=startOptions.indexOfSelectedItem-1
    return starters.indices.contains(index) ? starters[index] : nil
  }
  private var starting = false
  private lazy var boardButton = button(label("Создать доску", "Create board"), #selector(startBoard), id:"atlas.createBoard")
  private lazy var htmlButton = button(label("Открыть HTML…", "Open HTML…"), #selector(startHTML), id:"atlas.openHTML")
  private lazy var retryButton = button(label("Повторить", "Retry"), #selector(checkUpdates), id:"atlas.retry")
  private lazy var undoButton = button(label("Отменить", "Undo"), #selector(undoChange), id:"atlas.undo")
  private var undoSelection: [String: String]?
  private let boardIDs: Set<String> = ["atlas.canvas"]
  private let htmlIDs: Set<String> = ["atlas.artifacts"]
  private let boardDetail = NSTextField(wrappingLabelWithString: "")
  private let htmlDetail = NSTextField(wrappingLabelWithString: "")
  private let rows = NSStackView()
  private let status = NSTextField(wrappingLabelWithString: "")
  private(set) var busy = false
  private var queuedSwitches: [PluginInfo] = []
  private var links: [PluginLink] = []
  private var homeLinks: [() -> Void] = []
  private var failedInvitation: (() -> Void)?
  private weak var opener: NSWindow?
  private weak var responder: NSResponder?

  init(binaries: URL, state: URL, label: @escaping (String, String) -> String) {
    self.label = label
    self.state = state
    host = PluginHost(binaries: binaries, state: state)
    downloads = PluginDownloads(state: state)
    let binary = binaries.appendingPathComponent("atlas-host")
    bundledHost =
      FileManager.default.isExecutableFile(atPath: binary.path)
      && FileManager.default.isExecutableFile(
        atPath: binaries.appendingPathComponent("atlas-core").path)
    librarySize = Int64((try? binary.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0)
    let win = NSWindow(
      contentRect: NSRect(x: 0, y: 0, width: 770, height: 600),
      styleMask: [.titled, .closable, .resizable, .miniaturizable], backing: .buffered, defer: false
    )
    super.init(window: win)
    win.delegate=self
    win.title = label("Плагины Атласа", "Atlas Plugins")
    win.isReleasedWhenClosed = false
    win.minSize = NSSize(width: 710, height: 420)
    win.center()
    let content = win.contentView!
    let root = NSStackView()
    root.orientation = .vertical
    root.alignment = .leading
    root.spacing = 16
    root.translatesAutoresizingMaskIntoConstraints = false
    content.addSubview(root)
    NSLayoutConstraint.activate([
      root.topAnchor.constraint(equalTo: content.topAnchor, constant: 20),
      root.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 22),
      root.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -22),
      root.bottomAnchor.constraint(equalTo: content.bottomAnchor, constant: -18),
    ])
    let title = NSTextField(labelWithString: label("Плагины", "Plugins"))
    title.font = .systemFont(ofSize: 24, weight: .semibold)
    presets.addItems(withTitles: [
      label("Наборы…", "Presets…"), label("Отключить плагины", "Disable plugins"),
      label("Только библиотека", "Library only"), label("Все плагины", "All plugins"),
    ])
    presets.target = self
    presets.action = #selector(preset)
    more.isHidden = true
    let top = NSStackView(views: [title, NSView(), presets, more])
    filters.addItems(withTitles: [
      label("Все", "All"), label("Включены", "Enabled"), label("Установлены", "Installed"),
      label("Доступны", "Available"),
    ])
    filters.target = self
    filters.action = #selector(render)
    search.placeholderString = label("Название, команда или право", "Name, command or permission")
    search.delegate = self
    filters.addItem(withTitle: label("Обновления", "Updates"))
    filters.addItem(withTitle: label("Выключены", "Disabled"))
    checkButton.title = label("Проверить GitHub", "Check GitHub")
    checkButton.bezelStyle = .rounded
    checkButton.target = self
    checkButton.action = #selector(checkUpdates)
    let tools = NSStackView(views: [search, filters, refreshButton, checkButton])
    scroll.contentView = PluginListClip()
    scroll.hasVerticalScroller = true
    scroll.borderType = .bezelBorder
    scroll.drawsBackground = true
    rows.orientation = .vertical
    rows.alignment = .leading
    rows.spacing = 0
    rows.edgeInsets = NSEdgeInsets(top: 0, left: 14, bottom: 0, right: 14)
    rows.translatesAutoresizingMaskIntoConstraints = false
    scroll.documentView = rows
    rows.topAnchor.constraint(equalTo: scroll.contentView.topAnchor).isActive = true
    rows.widthAnchor.constraint(equalTo: scroll.contentView.widthAnchor).isActive = true
    scroll.heightAnchor.constraint(greaterThanOrEqualToConstant: 130).isActive = true
    status.textColor = .secondaryLabelColor
    status.maximumNumberOfLines = 3
    let bottom = NSStackView(views: [
      button(label("Папка пакетов", "Package folder"), #selector(folder)),
      button(label("Восстановление…", "Recovery…"), #selector(recovery)), NSView(),
      button(label("Выключить всё…", "Disable all…"), #selector(disableAll)),
    ])
    sections = [top, tools, scroll, bottom]
    welcome.isHidden = true
    undoButton.isHidden = true
    retryButton.isHidden = true
    let feedback = NSStackView(views: [status, undoButton, retryButton])
    feedback.alignment = .centerY
    status.setContentHuggingPriority(.init(1), for: .horizontal)
    status.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    for child in [top, tools, scroll, welcome, feedback, bottom] as [NSView] {
      root.addArrangedSubview(child)
      child.widthAnchor.constraint(equalTo: root.widthAnchor).isActive = true
    }
    setupWelcome()
  }

  required init?(coder: NSCoder) { fatalError() }

  private func button(_ title: String, _ action: Selector, id: String = "") -> NSButton {
    let control = NSButton(title: title, target: self, action: action)
    control.identifier = NSUserInterfaceItemIdentifier(id)
    return control
  }

  private func setupWelcome() {
    let heading = NSTextField(labelWithString: label("Что хотите сделать?", "What would you like to do?"))
    heading.font = .systemFont(ofSize: 26, weight: .semibold)
    let all = button(label("Все плагины", "All plugins"), #selector(showAll), id:"atlas.allPlugins")
    let local=button(label("Загрузить с диска", "Load from disk"),#selector(addLocalPackage),id:"atlas.local")
    startOptions.identifier=NSUserInterfaceItemIdentifier("atlas.starter")
    startOptions.addItems(withTitles:[label("Готовый набор…","Choose a set…")] + starters.map(\.name))
    startOptions.target=self
    startOptions.action = #selector(selectKit)
    let choices=NSStackView(views:[startOptions,all,local])
    choices.spacing=10
    let stack = NSStackView(views: [heading, boardButton, boardDetail, htmlButton, htmlDetail, kitDetail, startKitButton, choices])
    stack.orientation = .vertical
    stack.alignment = .centerX
    stack.spacing = 8
    for view in [heading, boardDetail, htmlDetail] { stack.setCustomSpacing(24, after: view) }
    for control in [boardButton, htmlButton, startKitButton] {
      control.controlSize = .large
      control.widthAnchor.constraint(equalToConstant: 236).isActive = true
    }
    for note in [boardDetail, htmlDetail, kitDetail] {
      note.textColor = .secondaryLabelColor
      note.alignment = .center
      note.widthAnchor.constraint(equalToConstant: 520).isActive = true
    }
    stack.translatesAutoresizingMaskIntoConstraints = false
    welcome.addSubview(stack)
    NSLayoutConstraint.activate([
      stack.centerXAnchor.constraint(equalTo: welcome.centerXAnchor),
      stack.centerYAnchor.constraint(equalTo: welcome.centerYAnchor),
      stack.topAnchor.constraint(greaterThanOrEqualTo: welcome.topAnchor),
    ])
  }

  func showFirstRun() {
    startOptions.selectItem(at:0)
    filters.selectItem(at: 0)
    search.stringValue = ""
    show(from: nil, firstRun: true)
  }

  @objc private func showAll() {
    starting = false
    render()
    window?.makeFirstResponder(search)
  }

  func show(from source: NSWindow?, link: PluginLink? = nil, firstRun: Bool = false) {
    starting = firstRun && usesDownloads
    if usesDownloads { render() }
    if busy {
      if let link, links.count < 16 { links.append(link) }
      showWindow(nil)
      return
    }
    if let source, source !== window {
      opener = source
      responder = source.firstResponder
    }
    showWindow(nil)
    performAction { [self] in
      try await reload()
      if usesDownloads && !checkedAtLaunch && link == nil { checkFeed(manual: false) }
      if let link {
        guard let plugin = await candidate(link.id),
          plugin.manifest.panel == "selection",
          permitsPanel(link.id,link.command),
          let command = plugin.manifest.commands.first(where: { $0.id == link.command })
        else {
          throw PluginFailure(
            message: label("Команда по ссылке недоступна.", "Unavailable command."))
        }
        let data = try await host.run("inspect", link.target.fields)
        guard let info = try JSONSerialization.jsonObject(with: data) as? [String: Any],
          let title = info["title"] as? String
        else { throw CocoaError(.fileReadCorruptFile) }
        let detail =
          command.title + " · " + title + "\n" + label("Ревизия ", "Revision ")
          + String(link.target.revision)
        if !plugin.enabled {
          guard try await activate(plugin, context: detail) else {
            cancelLink()
            return
          }
        } else if !confirm(plugin.manifest.name, detail, label("Открыть", "Open")) {
          cancelLink()
          return
        }
        try await openPanel(link.id, command: link.command, target: link.target)
      }
    }
  }

  private func cancelLink() {
    window?.orderOut(nil)
    restoreFocus()
  }

  private func restoreFocus() {
    opener?.makeKeyAndOrderFront(nil)
    if let responder { opener?.makeFirstResponder(responder) }
  }

  private func performAction(retry: Selector? = nil, _ body: @escaping () async throws -> Void) {
    guard !busy else { return }
    undoSelection = nil
    undoButton.isHidden = true
    retryButton.isHidden = true
    busy = true
    Task { @MainActor in
      defer {
        busy = false
        if !queuedSwitches.isEmpty { change(queuedSwitches.removeFirst()) }
        else if !links.isEmpty { show(from: nil, link: links.removeFirst()) }
        else if !homeLinks.isEmpty { homeLinks.removeFirst()() }
      }
      do { try await body() } catch {
        status.stringValue = pendingChanges.isEmpty ? error.localizedDescription :
          label("Окна обновлены не полностью. Нажмите «Обновить». ", "Some windows are out of date. Click Refresh. ") + error.localizedDescription
        if pendingChanges.isEmpty, let action = needsCleanup ? #selector(refresh) : retry {
          retryButton.action = action
          retryButton.isHidden = false
        }
      }
    }
  }

  private func allowUndo(_ previous: [String: String], _ message: String) {
    guard usesDownloads && previous != enabledPackages else { return }
    undoSelection = previous
    undoButton.isHidden = false
    status.stringValue = message
  }

  @objc private func undoChange() {
    guard let previous = undoSelection else { return }
    performAction { [self] in
      let ids = Set(previous.keys)
      guard ids.isSubset(of: installedIDs), componentInfo(ids).isEmpty else {
        throw PluginFailure(message: label("Состав плагинов изменился. Проверьте выбор.", "Plugins changed. Check your selection."))
      }
      try await prepareDisable(Set(enabledPackages.keys).subtracting(ids))
      if previous.isEmpty { _ = try await host.run("disableAll") }
      else { _ = try await host.run("enable", ["ids": Array(ids), "only": true, "approved": previous]) }
      try await reload()
    }
  }

  private func reload(revoked: [String] = [], openingLink:Bool = false) async throws {
    let before = enabledPackages
    pendingChanges.formUnion(revoked)
    if usesDownloads && !revoked.isEmpty { needsCleanup = true }
    defer { retryPendingChanges() }
    catalog = try await host.catalog()
    let after = enabledPackages
    if loadedCatalog {
      pendingChanges.formUnion(Set(before.keys).union(after.keys).filter { before[$0] != after[$0] })
    }
    loadedCatalog = true
    defer { render() }
    watching=watching.filter { catalog.locals?[$0.key] != nil && after[$0.key] != nil }
    var changedPanels=Set<String>()
    if let bridge, !bridge.matches(catalog) {
      changedPanels=try await bridge.refresh(catalog)
    }
    for (id, panel) in panels {
      let plugin = catalog.plugins.first { $0.manifest.id == id && $0.enabled }
      if let command=panel.commandID,!permitsPanel(id,command) {
        panel.updateAvailability(nil)
      } else if let plugin,before[id] != nil,(changedPanels.contains(id) || before[id] != after[id]) {
        panel.refreshLocal(plugin)
      } else if !openingLink || plugin == nil { panel.updateAvailability(plugin) }
    }
    artifacts?.canvas = libraryEnabled() && canvasEnabled
    if !artifactsEnabled { await artifacts?.pause() }
    if libraryEnabled() && !pendingChanges.isEmpty {
      try await applyPlugins(Array(pendingChanges))
    } else if usesDownloads && !pendingChanges.isDisjoint(with:activeServices) &&
                componentInfo(activeServices).isEmpty {
      startBackground()
    }
    if let artifacts, artifactsEnabled && artifacts.paused {
      try artifacts.resume(try await host.run("artifactPanel"))
    }
    pendingChanges.removeAll()
    if usesDownloads && needsCleanup {
      try await pruneComponents(installedIDs)
      needsCleanup = false
    }
  }

  private func retryPendingChanges() {
    if pendingChanges.isEmpty { retryCount=0; return }
    guard !retryScheduled, retryCount<3 else { return }
    retryScheduled=true
    DispatchQueue.main.asyncAfter(deadline:.now()+[0.5,2.0,5.0][retryCount]) { [weak self] in
      guard let self else { return }
      self.retryScheduled=false
      guard !self.pendingChanges.isEmpty else { return }
      if self.busy { self.retryPendingChanges(); return }
      self.retryCount+=1
      // Re-read the registry only. Replaying a toggle would invert the user's choice.
      self.refresh()
    }
  }

  @objc private func refresh() { performAction { [self] in try await reload() } }
  func controlTextDidChange(_ obj: Notification) { render() }

  private func matches(_ name: String, _ installed: Bool, _ on: Bool) -> Bool {
    let group = filters.indexOfSelectedItem
    return
      (group == 0 || (group == 1 && on) || (group == 2 && installed) || (group == 3 && !installed) || (group == 5 && installed && !on))
      && (search.stringValue.isEmpty || name.localizedCaseInsensitiveContains(search.stringValue))
  }

  private func row(_ title: String, _ detail: String, _ controls: [NSView]) {
    let name = NSTextField(labelWithString: title)
    name.font = .systemFont(ofSize: 14, weight: .semibold)
    name.lineBreakMode = .byTruncatingTail
    name.toolTip = title
    let note = NSTextField(wrappingLabelWithString: detail)
    note.textColor = .secondaryLabelColor
    note.font = .systemFont(ofSize: 12)
    note.maximumNumberOfLines = 4
    note.toolTip = detail
    let info = NSStackView(views: [name, note])
    info.orientation = .vertical
    info.alignment = .leading
    info.spacing = 5
    for field in [name, note] {
      field.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
      field.widthAnchor.constraint(equalTo: info.widthAnchor).isActive = true
    }
    let line = NSStackView(views: [info] + controls)
    line.distribution = .fill
    info.setContentHuggingPriority(.init(1), for: .horizontal)
    for control in controls {
      control.setContentHuggingPriority(.required, for: .horizontal)
      control.setContentCompressionResistancePriority(.required, for: .horizontal)
    }
    line.alignment = .centerY
    line.heightAnchor.constraint(greaterThanOrEqualTo: info.heightAnchor, constant: 24).isActive =
      true
    rows.addArrangedSubview(line)
    line.widthAnchor.constraint(equalTo: rows.widthAnchor, constant: -28).isActive = true
    let sep = NSBox()
    sep.boxType = .separator
    rows.addArrangedSubview(sep)
    sep.widthAnchor.constraint(equalTo: line.widthAnchor).isActive = true
  }

  private func details(_ p: PluginInfo) -> String {
    let m = p.manifest
    let size = p.size < 1000 ? "\(p.size) "+label("Б","B") : ByteCountFormatter.string(fromByteCount:p.size,countStyle:.file)
    return purpose(m) + " · \(m.version) · \(size)" + (m.dependencies.isEmpty ? "" :
      label(" · Требуется ", " · Requires ") + m.dependencies.joined(separator: ", "))
  }

  private func purpose(_ m: PluginInfo.Manifest) -> String {
    switch m.id {
    case "atlas.library": return label("Показывает ваши документы и последние проекты.", "Shows your documents and recent projects.")
    case "atlas.canvas": return label("Открывает холст для работы с экранами и кадрами.", "Opens a canvas for working with screens and frames.")
    case "atlas.artifacts": return label("Открывает ваши HTML-файлы без библиотеки.", "Opens your HTML files without Library.")
    case "atlas.discussions": return label("Сохраняет обсуждения и заметки на холсте.", "Saves discussions and notes on the canvas.")
    case "atlas.tasks": return label("Сохраняет задачи, ответы и решения.", "Saves tasks, replies and decisions.")
    case "atlas.assistants": return label("Позволяет запускать выбранные вами модели.", "Lets you run the models you choose.")
    case "atlas.backups": return label("Создаёт резервные копии проектов на этом Mac.", "Backs up projects on this Mac.")
    case "atlas.notifications": return label("Показывает уведомления на этом Mac.", "Shows notifications on this Mac.")
    case "atlas.tools": return label("Даёт внешним инструментам доступ к выбранным файлам.", "Gives external tools access to selected files.")
    case "atlas.lessons": return label("Показывает, как работать с холстом.", "Shows how to use the canvas.")
    case "atlas.diagnostics": return label("Сохраняет журнал ошибок на этом Mac.", "Saves an error log on this Mac.")
    case "atlas.team": return label("Синхронизирует правки в общих проектах.", "Syncs edits in shared projects.")
    default: return m.panel == "selection"
      ? label("Читает данные выбранного экрана.", "Reads the selected screen’s details.")
      : m.permissions.joined(separator: ", ")
    }
  }

  private func package(_ offer: PluginCatalog.Offer) -> PluginInfo {
    let r = offer.release
    return PluginInfo(manifest: r.manifest, size: Int64(r.size), hash: r.sha256,
                      enabled: false, installed: false, hasData: catalog.retained.contains(r.manifest.id))
  }

  private func offers(for ids: Set<String>) -> [PluginCatalog.Offer] {
    let offers = catalog.feed?.releases.filter {
      $0.compatible && !$0.installed && ids.contains($0.release.manifest.id)
    } ?? []
    return offers.count == ids.count ? offers : []
  }

  private func downloadSize(_ offers: [PluginCatalog.Offer], ids: Set<String>, total: Bool = false) -> String {
    let size = offers.reduce(Int64(0)) { $0 + Int64($1.release.size) }
    let extra = total ? downloadBytes(ids) : 0
    let bytes = ByteCountFormatter.string(fromByteCount: size + extra, countStyle: .file)
    if total && size == 0 { return "" }
    if total && (extra > 0 || componentInfo(ids).isEmpty) { return " · \(bytes)" }
    let packages = size == 0 ? "" : label("Загрузка · \(bytes).", "Download · \(bytes).")
    return (total ? "\n" : "") + [packages, componentInfo(ids)].filter { !$0.isEmpty }.joined(separator: " ")
  }

  private func renderWelcome() {
    let kit=chosenKit
    for view in [boardButton,boardDetail,htmlButton,htmlDetail] as [NSView] {view.isHidden=kit != nil}
    kitDetail.isHidden=kit==nil
    startKitButton.isHidden=kit==nil
    if let kit {
      let releases=offers(for:kit.moduleIDs)
      startKitButton.isEnabled = !releases.isEmpty
      let names=releases.map { $0.release.manifest.name }.joined(separator:" · ")
      let rights=kit.modules.contains("team") ? label("\nСовместный доступ только по приглашению.","\nSharing requires an invitation.") : ""
      kitDetail.stringValue=names+rights+downloadSize(releases,ids:kit.moduleIDs,total:true)
    }
    let board = offers(for: boardIDs), html = offers(for: htmlIDs)
    boardButton.isEnabled = !board.isEmpty
    htmlButton.isEnabled = !html.isEmpty
    boardDetail.stringValue = label(
      "Скачаем только холст. Библиотеку можно добавить позже",
      "Download Canvas only. You can add Library later")
      + downloadSize(board, ids: boardIDs, total: true)
    htmlDetail.stringValue = label(
      "Скачаем «Артефакты» для просмотра ваших HTML-файлов",
      "Download Artifacts to read your HTML files")
      + downloadSize(html, ids: htmlIDs, total: true)
    status.stringValue = feedNotice.isEmpty && loadedCatalog && board.isEmpty && html.isEmpty
      ? label("Откройте «Все плагины», чтобы проверить доступные версии.",
              "Open All plugins to check available versions.") : feedNotice
  }

  @objc private func startBoard() { start(boardIDs) }
  @objc private func selectKit() { renderWelcome() }
  @objc private func startKit() {
    guard let kit=chosenKit else {return}
    let releases=offers(for:kit.moduleIDs)
    guard !busy,!releases.isEmpty else {return}
    performAction(retry:#selector(startKit)) { [self] in
      let selected=Dictionary(uniqueKeysWithValues:releases.map{($0.release.manifest.id,$0.release.sha256)})
      try await installReleases(releases,enable:[],select:selected,sections:kit.sections)
      window?.orderOut(nil)
      openHome()
    }
  }
  @objc private func startHTML() { start(htmlIDs) }

  private func start(_ ids: Set<String>) {
    let releases = offers(for: ids)
    guard !busy && !releases.isEmpty else { return }
    boardButton.isEnabled = false
    htmlButton.isEnabled = false
    performAction(retry: ids == boardIDs ? #selector(startBoard) : #selector(startHTML)) { [self] in
      try await installReleases(releases, enable: Array(ids))
      if ids == boardIDs {
        window?.orderOut(nil)
        createBoard()
      }
      else {
        try await presentReader(nil)
        artifacts?.importHTML()
      }
    }
  }

  @objc private func startScreen() { showFirstRun() }

  private func renderMore() {
    more.removeAllItems()
    more.addItem(withTitle: label("Ещё", "More"))
    func add(_ title: String, _ action: Selector, _ id: String = "") {
      let item = buttonItem(title, action, id)
      if !id.isEmpty { item.identifier = NSUserInterfaceItemIdentifier(id) }
      more.menu?.addItem(item)
    }
    if installedIDs.isEmpty { add(label("Начальный экран", "Start screen"), #selector(startScreen)) }
    add(label("Только библиотека", "Library only"), #selector(libraryPreset))
    add(label("Все плагины", "All plugins"), #selector(allPreset))
    if !enabledPackages.isEmpty { add(label("Выключить все", "Disable all"), #selector(disableAll)) }
    more.menu?.addItem(.separator())
    add(label("Проверить обновления", "Check for updates"), #selector(checkUpdates))
    add(label("Загрузить с диска…", "Load from disk…"), #selector(addLocalPackage),"atlas.local")
    add(label("Открыть папку плагинов", "Open plugins folder"), #selector(folder))
    add(label("Обновить список из папки", "Refresh local plugins"), #selector(refresh))
    add(label("Восстановление…", "Recovery…"), #selector(recovery))
    if !hasWindows() && libraryEnabled() {
      add(label("Остановить фоновую работу…", "Stop background activity…"), #selector(toggleLibrary))
    } else if !libraryEnabled() && !activeServices.isEmpty && componentInfo(activeServices).isEmpty {
      add(label("Возобновить фоновую работу", "Resume background activity"), #selector(resumeBackground))
    }
    if !installedIDs.isEmpty || !catalog.retained.isEmpty || !catalog.errors.isEmpty
      || catalog.plugins.contains(where: \.hasData) || hasComponents() {
      more.menu?.addItem(.separator())
      add(label("Удалить все…", "Remove all…"), #selector(removeAll), "atlas.removeAll")
    }
  }

  @objc private func render() {
    let first = starting && installedIDs.isEmpty
    welcome.isHidden = !first
    sections.forEach { $0.isHidden = first }
    sections.last?.isHidden = first || usesDownloads
    retryButton.isHidden = !usesDownloads || !feedFailed
    retryButton.action = #selector(checkUpdates)
    if first {
      window?.title = label("Атлас", "Atlas")
      renderWelcome()
      return
    }
    window?.title = label("Плагины Атласа", "Atlas Plugins")
    presets.isHidden = usesDownloads
    refreshButton.isHidden = usesDownloads
    checkButton.isHidden = usesDownloads
    more.isHidden = !usesDownloads
    if usesDownloads { renderMore() }
    let offset=scroll.contentView.bounds.origin
    let focused=(window?.firstResponder as? NSControl)?.identifier
    defer {
      window?.contentView?.layoutSubtreeIfNeeded()
      scroll.contentView.scroll(to:scroll.contentView.constrainBoundsRect(
        NSRect(origin:offset,size:scroll.contentView.bounds.size)).origin)
      scroll.reflectScrolledClipView(scroll.contentView)
      if let focused, !focused.rawValue.isEmpty,
         let control=rows.arrangedSubviews.flatMap(\.subviews).first(where:{$0.identifier==focused}) {
        window?.makeFirstResponder(control)
      }
    }
    checkButton.isEnabled = !checking
    if !feedFailed { checkButton.toolTip = nil }
    checkButton.title = feedFailed ? label("Повторить", "Retry") : label("Проверить GitHub", "Check GitHub")
    rows.arrangedSubviews.forEach { $0.removeFromSuperview() }
    if filters.indexOfSelectedItem == 4 {
      renderUpdates()
      return
    }
    let active = libraryEnabled()
    let missing = componentInfo(installedIDs)
    if usesDownloads && !missing.isEmpty && search.stringValue.isEmpty && filters.indexOfSelectedItem != 3 {
      let action = enabledPackages.isEmpty ? label("Скачать", "Download") :
        label("Скачать и продолжить", "Download and continue")
      let repair = button(action, #selector(restoreComponents), id:"atlas.restoreComponents")
      repair.bezelColor = .controlAccentColor
      row(label("Ваши проекты и настройки останутся на месте", "Your projects and settings will stay in place"),
          missing, [repair])
    }
    let library = label("Локальная служба", "Local service")
    if !usesDownloads && matches(library + " HTML", true, active) && (!active || !hasWindows()) {
      let toggle = button(
        active ? label("Выключить…", "Disable…") : label("Включить", "Enable"),
        #selector(toggleLibrary))
      toggle.isEnabled = bundledHost
      let size = ByteCountFormatter.string(fromByteCount: librarySize, countStyle: .file)
      row(
        library,
        bundledHost
          ? label(
            "Встроенная служба · \(size) · Личные и общие проекты\nНе требует сетевых модулей",
            "Built-in service · \(size) · Personal and shared projects\nNetwork modules optional")
          : label("Служба недоступна", "Service unavailable"), [toggle])
    }
    let local = Set(catalog.plugins.map(\.manifest.id))
    let additional = (catalog.feed?.releases ?? []).filter {
      usesDownloads && !$0.installed && !local.contains($0.release.manifest.id)
    }
    let offers = Dictionary(uniqueKeysWithValues: additional.map { ($0.release.manifest.id, $0) })
    let primary=["atlas.library","atlas.canvas","atlas.artifacts"]
    let sorted=(catalog.plugins + additional.map(package)).sorted {
      (primary.firstIndex(of:$0.manifest.id) ?? primary.count) < (primary.firstIndex(of:$1.manifest.id) ?? primary.count)
    }
    for p in sorted {
      let m = p.manifest
      let tags =
        [m.id, m.name, details(p)] + m.permissions + m.commands.flatMap { [$0.title, $0.id] }
      guard matches(tags.joined(separator: " "), p.installed, p.enabled) else { continue }
      let state = p.installed ? label("Выключен", "Disabled") : label("Доступен", "Available")
      var controls: [NSView] = []
      if p.enabled && m.panel == "document" {
        controls.append(button(label("Открыть", "Open"), #selector(openReader)))
      } else if p.enabled && m.panel == "canvas" {
        controls.append(button(label("Открыть холст", "Open Canvas"), #selector(openCanvas)))
      } else if p.enabled && m.panel == "library" {
        controls.append(button(label("Открыть библиотеку", "Open Library"), #selector(showHome)))
      } else if p.enabled && !m.commands.isEmpty {
        let menu = NSPopUpButton(frame: .zero, pullsDown: true)
        menu.addItem(withTitle: label("Команды", "Commands"))
        for c in m.commands {
          let item = NSMenuItem(title: c.title, action: #selector(invoke(_:)), keyEquivalent: "")
          item.target = self
          item.representedObject = [m.id, c.id]
          menu.menu?.addItem(item)
        }
        controls.append(menu)
      }
      if p.installed {
        let control=NSSwitch()
        control.identifier=NSUserInterfaceItemIdentifier(m.id)
        control.state=p.enabled ? .on : .off
        if let queued=queuedSwitches.first(where:{$0.manifest.id==m.id}) {
          control.state=queued.enabled ? .off : .on
          control.isEnabled=false
        }
        control.target=self
        control.action=#selector(toggle(_:))
        control.setAccessibilityLabel(m.name)
        control.toolTip=details(p)
        controls.append(control)
      } else if let offer = offers[m.id] {
        let download = button(label("Скачать…","Download…"), #selector(update(_:)), id:m.id)
        download.isEnabled = offer.compatible
        download.setAccessibilityLabel(download.title + " " + m.name)
        download.toolTip = details(p) + "\n" + m.permissions.joined(separator: ", ")
        controls.append(download)
      } else {
        controls.append(button(label("Установить…","Install…"),#selector(toggle(_:)),id:m.id))
      }
      if p.installed || p.hasData {
        let menu = NSPopUpButton(frame: .zero, pullsDown: true)
        menu.addItem(withTitle: "•••")
        menu.setAccessibilityLabel(label("Действия с плагином", "Plugin actions") + " " + m.name)
        if p.installed {
          menu.menu?.addItem(
            buttonItem(label("Удалить пакет…", "Remove package…"), #selector(remove(_:)), m.id))
        }
        if catalog.feed?.rollback.contains(m.id) == true {
          menu.menu?.addItem(
            buttonItem(
              label("Вернуть прежнюю версию…", "Roll back…"), #selector(rollback(_:)), m.id))
        }
        if p.hasData {
          menu.menu?.addItem(
            buttonItem(label("Удалить данные…", "Delete data…"), #selector(erase(_:)), m.id))
        }
        controls.append(menu)
      }
      let name = usesDownloads && m.id == "atlas.canvas" ? label("Холст", "Canvas") : m.name
      if let offer = offers[m.id], !offer.compatible {
        let reason = catalog.feed?.expired == true
          ? label("Обновите список плагинов.", "Refresh the plugin list.")
          : label("Нужна совместимая версия Атласа от ", "Requires a compatible Atlas version from ") + offer.release.minApp
        row(name, purpose(m) + "\n" + reason, controls)
      } else {
        row(p.enabled || offers[m.id] != nil ? name : "\(name) · \(state)",
            usesDownloads ? purpose(m) : details(p), controls)
      }
    }
    for id in catalog.retained where offers[id] == nil && filters.indexOfSelectedItem == 0 && matches(id, false, false) {
      let menu = NSPopUpButton(frame: .zero, pullsDown: true)
      menu.addItem(withTitle: label("Данные", "Data"))
      menu.menu?.addItem(
        buttonItem(label("Удалить данные…", "Delete data…"), #selector(erase(_:)), id))
      row(
        id, label("Данные сохранены. Пакет недоступен.", "Data retained. Package unavailable."),
        [menu])
    }
    if rows.arrangedSubviews.isEmpty && usesDownloads && !feedNotice.isEmpty && sorted.isEmpty {
      row(label("Плагины Атласа", "Atlas plugins"), feedNotice, [])
      status.stringValue = ""
      return
    }
    if rows.arrangedSubviews.isEmpty {
      row(
        label("Нет подходящих плагинов", "No matching plugins"),
        label("Проверьте фильтр и папку пакетов.", "Check filters or the package folder."), [])
    }
    let totals=label("Включено \(enabledPackages.count) из \(installedIDs.count)",
                     "\(enabledPackages.count) of \(installedIDs.count) enabled")
    let hint =
      catalog.sandbox
      ? label(
        "Тестовый профиль · Разрешены неподписанные примеры",
        "Test profile · Unsigned examples allowed")
      : installedIDs.isEmpty && usesDownloads
        ? label("Перед установкой вы увидите размер загрузки и права плагина.",
                "You’ll see the download size and permissions before installing.")
        : totals + label(" · Переключение сохраняет открытые окна.", " · Switching keeps your windows open.")
    let count = catalog.feed?.releases.filter { !usesDownloads || $0.installed }.count ?? 0
    if usesDownloads && !feedNotice.isEmpty {
      status.stringValue = feedNotice
      return
    }
    status.stringValue =
      catalog.errors.first
      ?? (count > 0
        ? label("Новые выпуски в разделе «Обновления» · \(count)", "Releases in Updates · \(count)")
        : hint)
  }

  private func buttonItem(_ title: String, _ action: Selector, _ id: String) -> NSMenuItem {
    let item = NSMenuItem(title: title, action: action, keyEquivalent: "")
    item.target = self
    item.representedObject = id
    return item
  }

  private func confirm(
    _ title: String, _ detail: String, _ action: String, destructive: Bool = false
  ) -> Bool {
    let alert = NSAlert()
    alert.messageText = title
    alert.informativeText = detail
    let ok = alert.addButton(withTitle: action)
    let cancel = alert.addButton(withTitle: label("Отмена", "Cancel"))
    if destructive {
      ok.hasDestructiveAction = true
      ok.keyEquivalent = ""
      cancel.keyEquivalent = "\r"
    }
    return alert.runModal() == .alertFirstButtonReturn
  }

  private func prepareDisable(_ ids: Set<String>) async throws {
    if !ids.isDisjoint(with:editors.keys) {
      throw PluginFailure(message:"Сохраните или отмените правку в открытом редакторе.")
    }
    if ids.contains("atlas.artifacts") && artifacts?.writing == true {
      throw PluginFailure(message:label("Дождитесь завершения записи артефакта.", "Wait for the artifact to finish saving."))
    }
    guard libraryEnabled() else { return }
    try await flushCommands(Array(ids))
    let services=activeServices.intersection(ids).map { String($0.dropFirst("atlas.".count)) }
    if !services.isEmpty { try await checkServices(services) }
    if ids.contains("atlas.library") { try await flushLibraries() }
    if !ids.isDisjoint(with:["atlas.canvas","atlas.discussions"]) { try await flushCanvases() }
  }

  private func installing(
    _ ids: Set<String>, packages: [PluginCatalog.Offer] = [], apply: () async throws -> Void
  ) async throws {
    var staged: [String] = []
    do {
      for offer in packages {
        let name = offer.release.manifest.name
        status.stringValue = label("Скачиваю и проверяю «\(name)»…", "Downloading and verifying \(name)…")
        staged.append(offer.release.sha256)
        try await downloads.stage(offer, host: host)
      }
      if usesDownloads && !componentInfo(ids).isEmpty {
        status.stringValue = label("Скачиваю файлы для работы плагинов…", "Downloading files for your plugins…")
        try await ensureComponents(ids)
      }
      try await apply()
    } catch {
      guard usesDownloads else { throw error }
      var problems = [error is URLError
        ? label("Загрузка прервалась. Проверьте интернет и повторите.", "Download interrupted. Check your connection and try again.")
        : error.localizedDescription]
      if !staged.isEmpty {
        do { _ = try await host.run("discardDownloads", ["hashes": staged]) }
        catch { problems.append(error.localizedDescription) }
      }
      do {
        catalog = try await host.catalog()
        try await pruneComponents(installedIDs)
      } catch { problems.append(error.localizedDescription) }
      render()
      throw PluginFailure(message: problems.joined(separator: "\n"))
    }
  }

  private func installReleases(_ offers: [PluginCatalog.Offer], enable: [String],
                               select: [String: String]? = nil, sections:[String]=[]) async throws {
    let approved = Dictionary(uniqueKeysWithValues: offers.map {
      ($0.release.manifest.id, $0.release.sha256)
    })
    try await installing(Set((select ?? approved).keys), packages: offers) {
      var selection=select
      if !sections.isEmpty {
        let ids=sections.map{"atlas."+$0}
        let entries=try await JSONDecoder().decode([PluginInfo].self,from:host.run("plan",["ids":ids]))
        guard entries.count==ids.count,entries.allSatisfy({$0.manifest.panel=="section"}) else {throw invalidChoice}
        for item in entries {selection?[item.manifest.id]=item.hash}
      }
      if !approved.isEmpty {
        if approved["atlas.library"] != nil { try await flushLibraries() }
        var fields: [String: Any] = ["approved": approved]
        if !enable.isEmpty { fields["enable"] = enable }
        _ = try await host.run("update", fields)
      }
      if let selection {
        _ = try await host.run("enable", ["ids": Array(selection.keys), "only": true, "approved": selection])
      }
    }
    try await reload()
  }

  private func candidate(_ id: String) async -> PluginInfo? {
    if let local = catalog.plugins.first(where: { $0.manifest.id == id }) { return local }
    guard usesDownloads else { return nil }
    if offers(for: [id]).isEmpty {
      if !checking { checkFeed(manual: true) }
      await feedTask?.value
    }
    return offers(for: [id]).first.map(package)
  }

  private func activate(_ item: PluginInfo, context: String? = nil) async throws -> Bool {
    let m = item.manifest
    if !item.enabled && catalog.plugins.contains(where: { $0.manifest.id == m.id }) {
      return try await enable([m.id], context: context, selected: context == nil ? item : nil)
    }
    let ids: Set<String> = [m.id]
    if item.enabled && componentInfo(ids).isEmpty { return true }
    let releases = offers(for: ids)
    let detail = [context, purpose(m), downloadSize(releases, ids: ids)].compactMap { $0 }.joined(separator: "\n\n")
    let title = item.enabled ? label("Скачать файлы для «\(m.name)»?", "Download files for \(m.name)?") :
      label("Установить и включить «\(m.name)»?", "Install and enable \(m.name)?")
    guard confirm(title, detail, label("Скачать и открыть", "Download and open")) else { return false }
    if item.enabled {
      try await installing(ids) {}
      try await reload()
    } else {
      try await installReleases(releases, enable: [m.id])
    }
    return true
  }

  private func enable(_ ids: [String], context: String? = nil, selected:PluginInfo? = nil) async throws -> Bool {
    let plan = try await JSONDecoder().decode(
      [PluginInfo].self, from: host.run("plan", ["ids": ids]))
    let changes = plan.filter { !$0.enabled }
    if changes.isEmpty { return true }
    let summary = changes.map { $0.manifest.name + "\n" + details($0) }.joined(separator: "\n\n")
    let componentNotice = componentInfo(Set(plan.map(\.manifest.id)))
    let direct = componentNotice.isEmpty && changes.count==1 && selected?.installed==true && selected?.hash==changes[0].hash
      && selected?.manifest.id==changes[0].manifest.id
    guard direct || confirm(
        label("Подключить плагины?", "Enable plugins?"),
        (catalog.sandbox ? label("Только тестовый профиль\n\n", "Test profile only\n\n") : "")
          + (context.map { $0 + "\n\n" } ?? "") + summary
          + (componentNotice.isEmpty ? "" : "\n\n" + componentNotice),
        label("Подключить", "Enable"))
    else { return false }
    let approved = Dictionary(uniqueKeysWithValues: changes.map { ($0.manifest.id, $0.hash) })
    try await installing(Set(plan.map(\.manifest.id))) {
      _ = try await host.run("enable", ["ids": ids, "approved": approved])
    }
    pendingChanges.formUnion(approved.keys)
    try await reload(openingLink:context != nil)
    return true
  }

  @objc private func toggle(_ sender: NSControl) {
    guard let id = sender.identifier?.rawValue,
      let item = catalog.plugins.first(where: { $0.manifest.id == id })
    else { return }
    if busy {
      if let control=sender as? NSSwitch, !queuedSwitches.contains(where:{$0.manifest.id==id}) {
        control.isEnabled=false
        queuedSwitches.append(item)
      }
      return
    }
    sender.isEnabled=false
    change(item)
  }

  private func change(_ item:PluginInfo) {
    let id=item.manifest.id
    performAction { [self] in
      var completed=false
      defer { if !completed { render() } }
      guard let latest=catalog.plugins.first(where:{$0.manifest.id==id}), latest.hash==item.hash,
            latest.enabled==item.enabled else {
        throw PluginFailure(message:label("Состав плагинов изменился. Проверьте выбор.", "Plugins changed. Check your selection."))
      }
      let previous = enabledPackages
      if item.enabled {
        try await prepareDisable([id])
        _ = try await host.run("disable", ["id": id])
        pendingChanges.insert(id)
        try await reload()
        completed=true
      } else {
        completed = try await enable([id],selected:item)
      }
      if completed {
        let name = item.manifest.name
        allowUndo(previous, item.enabled ? label("Выключено · \(name)", "Disabled · \(name)") :
                                            label("Включено · \(name)", "Enabled · \(name)"))
      }
    }
  }

  private func canReplace(_ ids: Set<String>) -> Bool {
    if (ids.contains("atlas.canvas") && canvasCount() > 0)
      || (ids.contains("atlas.artifacts") && artifacts != nil)
      || panels.contains(where: { ids.contains($0.key) && $0.value.window?.isVisible == true })
    {
      status.stringValue = label(
        "Сохраните изменения и закройте окно этого плагина. Затем повторите действие.",
        "Save your changes and close this plugin’s window, then try again.")
      return false
    }
    return true
  }

  private func canRemove(_ id: String?) -> Bool {
    let ids = id.map { Set([$0]) } ?? installedIDs
    guard canReplace(ids) else { return false }
    if usesDownloads && hasWindows() && installedIDs.subtracting(ids).isSubset(of: ["atlas.selection"]) {
      status.stringValue = label(
        "Сохраните изменения и закройте окна библиотеки и холста. Затем повторите удаление.",
        "Save your changes and close Library and Canvas windows before removing these plugins.")
      return false
    }
    return true
  }

  private func removePackages(_ id: String?, erase: Bool) async throws {
    let ids = id.map { Set([$0]) } ?? installedIDs
    try await prepareDisable(ids)
    guard canRemove(id) else { return }
    if let id {
      let fields: [String: Any] = erase ? ["id": id, "erase": true, "confirm": id] : ["id": id]
      _ = try await host.run("remove", fields)
    } else {
      _ = try await host.run("removeAll", ["confirm": "all", "erase": erase])
    }
    pendingChanges.formUnion(ids.intersection(enabledPackages.keys))
    needsCleanup = usesDownloads
    try await reload()
    status.stringValue = label("Готово. Ваши документы сохранены.", "Done. Your documents are safe.")
  }

  @objc private func remove(_ sender: NSMenuItem) {
    if let id = sender.representedObject as? String { confirmRemoval(id) }
  }

  @objc private func removeAll() { confirmRemoval(nil) }

  private func confirmRemoval(_ id: String?) {
    guard !busy, canRemove(id) else { return }
    let alert = NSAlert()
    if let id {
      guard let name = catalog.plugins.first(where: { $0.manifest.id == id })?.manifest.name else { return }
      alert.messageText = label("Удалить «\(name)»?", "Remove \(name)?")
      alert.informativeText = label(
        "Атлас удалит все версии плагина и файлы, которые больше не нужны. Ваши документы останутся.",
        "Atlas will remove all versions of this plugin and files no longer needed. Your documents stay on this Mac.")
    } else {
      alert.messageText = label("Удалить все плагины?", "Remove all plugins?")
      alert.informativeText = label(
        "Останутся Атлас, список доступных плагинов и ваши документы. Плагины можно скачать снова.",
        "Atlas, the list of available plugins and your documents will stay. You can download the plugins again.")
    }
    let title = id == nil ? label("Удалить и настройки всех плагинов", "Also delete all plugin preferences") :
                            label("Удалить и настройки этого плагина", "Also delete this plugin’s preferences")
    let erase = NSButton(checkboxWithTitle: title, target: nil, action: nil)
    erase.identifier = NSUserInterfaceItemIdentifier("atlas.erasePreferences")
    erase.sizeToFit()
    alert.accessoryView = erase
    let ok = alert.addButton(withTitle: id == nil ? label("Удалить все", "Remove all") : label("Удалить пакет", "Remove package"))
    ok.hasDestructiveAction = true
    ok.keyEquivalent = ""
    alert.addButton(withTitle: label("Отмена", "Cancel")).keyEquivalent = "\r"
    guard alert.runModal() == .alertFirstButtonReturn else { return }
    performAction { [self] in try await removePackages(id, erase: erase.state == .on) }
  }

  @objc private func restoreComponents() {
    let ids = installedIDs
    guard !ids.isEmpty && !componentInfo(ids).isEmpty else { return }
    performAction(retry: #selector(restoreComponents)) { [self] in
      try await installing(ids) {}
      needsCleanup = true
      try await reload()
      status.stringValue = label("Готово. Настройки плагинов сохранены.", "Ready. Your plugin settings were kept.")
      if catalog.plugins.contains(where: { $0.enabled && ($0.manifest.panel=="section" ||
            ["atlas.library","atlas.tasks","atlas.discussions"].contains($0.manifest.id)) }) {
        if !hasWindows() {window?.orderOut(nil); openHome()}
      } else if canvasEnabled {
        window?.orderOut(nil)
        resumeCanvas()
      } else if !activeServices.isEmpty {
        startBackground()
      }
    }
  }

  @objc private func erase(_ sender: NSMenuItem) {
    guard let id = sender.representedObject as? String,
      confirm(
        label("Удалить настройки плагина?", "Delete plugin preferences?"),
        label(
          "Атлас забудет последнюю команду или выбор документа. Документы и пакет останутся.",
          "Forget the last command or document choice. Documents and the package are kept."),
        label("Удалить данные", "Delete data"), destructive: true)
    else { return }
    performAction { [self] in
      _ = try await host.run("erase", ["id": id, "confirm": id])
      try await reload()
    }
  }

  @objc private func resumeBackground() {
    startBackground()
    render()
  }
  @objc private func toggleLibrary() {
    guard !busy else { return }
    let enable = !libraryEnabled()
    if !enable {
      guard !hasWindows() else {
        status.stringValue=label("В открытых окнах нужна локальная служба. Плагины можно выключить отдельно.",
                                 "Open windows need the local service. You can turn plugins off independently.")
        return
      }
      guard confirm(label("Остановить локальную службу?", "Stop the local service?"),
                    label("Фоновые задания и обмен остановятся. Очередь останется в библиотеке.",
                          "Background tasks and sync will stop. The library keeps the queue."),
                    label("Выключить", "Disable"),destructive:true) else { return }
    }
    setLibrary(enable)
    libraryChanged(enable)
    render()
  }

  @objc private func disableAll() {
    guard !busy, usesDownloads || confirm(
      label("Выключить все плагины?", "Disable all plugins?"),
      label("Открытые окна останутся на месте. Чтобы продолжить, включите нужные плагины.",
            "Open windows stay in place. Enable the plugins you need to continue."),
      label("Выключить", "Disable"),destructive:true) else { return }
    performAction { [self] in
      let previous = enabledPackages
      try await prepareDisable(Set(enabledPackages.keys))
      _ = try await host.run("disableAll")
      pendingChanges.formUnion(enabledPackages.keys)
      try await reload()
      if !usesDownloads && !hasWindows() { setLibrary(false); libraryChanged(false); render() }
      allowUndo(previous, label("Все плагины выключены.", "All plugins are off."))
    }
  }

  @objc private func libraryPreset() { applyPreset(onlyLibrary: true) }
  @objc private func allPreset() { applyPreset(onlyLibrary: false) }

  private func applyPreset(onlyLibrary: Bool) {
    guard !busy else { return }
    let local = catalog.plugins.filter { !onlyLibrary || $0.manifest.id == "atlas.library" }
    let known = Set(local.map(\.manifest.id))
    let downloads = catalog.feed?.releases.filter {
      usesDownloads && $0.compatible && !$0.installed && !known.contains($0.release.manifest.id)
        && (!onlyLibrary || $0.release.manifest.id == "atlas.library")
    } ?? []
    let selection = local + downloads.map(package)
    guard !selection.isEmpty else {
      status.stringValue = label("Не удалось найти плагины. Обновите список.", "No plugins found. Refresh the list.")
      if !checking { checkFeed(manual: true) }
      return
    }
    let approved = Dictionary(uniqueKeysWithValues: selection.map { ($0.manifest.id, $0.hash) })
    let ids = Set(approved.keys)
    if !usesDownloads || !ids.isSubset(of: installedIDs) || !componentInfo(ids).isEmpty {
      let rights = selection.filter { !$0.enabled }.map { $0.manifest.name + " · " + purpose($0.manifest) }
      let title = onlyLibrary ? label("Оставить только библиотеку?", "Use Library only?") :
        label("Включить все доступные плагины?", "Enable all available plugins?")
      let action = onlyLibrary && !usesDownloads ? label("Применить", "Apply") : label("Подключить", "Enable")
      guard confirm(title, rights.joined(separator: "\n") + "\n\n" + downloadSize(downloads, ids: ids), action)
      else { return }
    }
    performAction { [self] in
      let previous = enabledPackages
      try await prepareDisable(Set(previous.keys).subtracting(ids))
      if local.isEmpty && previous.isEmpty {
        try await installReleases(downloads, enable: Array(ids))
      } else {
        try await installReleases(downloads, enable: [], select: approved)
      }
      if !libraryEnabled() && (!usesDownloads || enabledPackages["atlas.library"] != nil) { setLibrary(true) }
      allowUndo(previous, onlyLibrary ? label("Включена только библиотека.", "Only Library is on.") :
                                       label("Плагины включены.", "Plugins enabled."))
    }
  }

  @objc private func preset() {
    let choice = presets.indexOfSelectedItem
    presets.selectItem(at: 0)
    if choice == 1 {
      disableAll()
      return
    }
    guard choice > 1 && bundledHost else { return }
    applyPreset(onlyLibrary: choice == 2)
  }

  @objc private func folder() {
    do {
      let folder = state.appendingPathComponent("PluginCatalog", isDirectory: true)
      try FileManager.default.createDirectory(
        at: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
      guard NSWorkspace.shared.open(folder) else { throw CocoaError(.fileReadUnknown) }
    } catch { status.stringValue = error.localizedDescription }
  }

  @objc private func recovery() { recover() }

  @objc private func invoke(_ sender: NSMenuItem) {
    guard let values = sender.representedObject as? [String], values.count == 2 else { return }
    performAction { [self] in
      if let plugin=catalog.plugins.first(where:{$0.manifest.id==values[0] && $0.enabled}),
         catalog.locals?[values[0]] != nil, let window {
        if let result=try await invokeExtension(plugin,values[1],window:window,selection:{[weak self] in await self?.selectedScreen?()}) {
          status.stringValue=result
        }
        return
      }
      guard let current = await selectedScreen?() else {
        throw PluginFailure(
          message: label(
            "Сначала выберите экран личного документа.", "Select a personal screen first."))
      }
      try await openPanel(values[0], command: values[1], target: current)
    }
  }

  private func permitsPanel(_ id:String,_ command:String) -> Bool {
    guard let descriptor=catalog.locals?[id]?.descriptor else {return true}
    return descriptor.actions.contains{ $0.command==command && $0.result=="selection" }
  }

  private func openPanel(_ id: String, command: String, target: PluginTarget) async throws {
    guard permitsPanel(id,command),let plugin = catalog.plugins.first(where: { $0.manifest.id == id && $0.enabled }) else {
      throw PluginFailure(message: label("Плагин выключен.", "Plugin disabled."))
    }
    if bridge?.target != target {
      closePanel()
      bridge = try await PluginBridge.make(host: host, catalog: catalog, state: state, target: target, sdkHost:sdkHost())
    }
    if let previous = panels.removeValue(forKey: id) { close(previous) }
    let preview = catalog.sandbox ? state.appendingPathComponent("PluginCatalog", isDirectory: true) : nil
    let next = PluginPanel(host: host, previewDirectory: preview, bridge: bridge)
    panels[id] = next
    next.onApplied = { [weak self] updated in
      guard let self, let index = self.catalog.plugins.firstIndex(where: { $0.manifest.id == id })
      else { return }
      if let updated { self.catalog.plugins[index] = updated }
      self.catalog.plugins[index].hasData = true
      self.render()
    }
    next.onClose = { [weak self] in
      self?.panels.removeValue(forKey: id)
      if self?.panels.isEmpty == true { self?.bridge = nil }
      self?.restoreFocus()
    }
    next.present(plugin, command: command, target: target)
  }

  func libraryChanged(_ enabled: Bool) { artifacts?.canvas = enabled && canvasEnabled }

  func panelCode(library: Bool) async throws -> PluginCode {
    try await JSONDecoder().decode(PluginCode.self, from: host.run(library ? "libraryPanel" : "canvasPanel"))
  }
  func enableHome(invitation: Bool = false, _ action: @escaping () -> Void) {
    if busy {
      if homeLinks.count < 16 {
        homeLinks.append { [weak self] in self?.enableHome(invitation: invitation, action) }
      }
      return
    }
    guard invitation else { openPlugin("atlas.library") { action() }; return }
    failedInvitation = nil
    performAction(retry: #selector(retryInvitation)) { [self] in
      do {
        guard try await prepareInvitation() else { return }
        if starting { window?.orderOut(nil) }
        action()
      } catch {
        failedInvitation = action
        showWindow(nil)
        throw error
      }
    }
  }

  @objc private func retryInvitation() {
    if let action = failedInvitation { enableHome(invitation: true, action) }
  }

  private func prepareInvitation() async throws -> Bool {
    let ids: Set<String> = ["atlas.library", "atlas.team"]
    let checkingCatalog = checking
    await feedTask?.value
    try await reload()
    let restoring = !componentInfo(ids).isEmpty
    if ids.isSubset(of: enabledPackages.keys) && !restoring { return true }
    if !checkingCatalog && !ids.isSubset(of: installedIDs) &&
       (catalog.feed?.expired != false || catalog.feed?.invalid != false || offers(for: ids.subtracting(installedIDs)).isEmpty) {
      checkFeed(manual: true)
      await feedTask?.value
    }
    let missing = ids.subtracting(installedIDs)
    let releases = offers(for: missing)
    guard releases.count == missing.count else {
      throw PluginFailure(message: label("Не удалось загрузить список плагинов для приглашения. Проверьте интернет.",
                                         "Couldn’t load the plugins for this invitation. Check your connection."))
    }
    let detail = label("Включим библиотеку и командную работу. Подключение к проекту вы подтвердите отдельно.",
                       "Enable Library and Team. You’ll confirm joining the project separately.")
    let size = downloadSize(releases, ids: ids)
    guard confirm(label("Открыть приглашение?", "Open invitation?"),
                  size.isEmpty ? detail : detail + "\n\n" + size,
                  label("Продолжить", "Continue")) else { return false }
    let hashes = Dictionary(uniqueKeysWithValues: releases.map { ($0.release.manifest.id, $0.release.sha256) })
    let installed = catalog.plugins.filter { $0.installed && ids.contains($0.manifest.id) }
    let approved = Dictionary(uniqueKeysWithValues: installed.map { ($0.manifest.id, $0.hash) })
    try await installing(ids, packages: releases) {
      if !hashes.isEmpty { _ = try await host.run("update", ["approved":hashes]) }
      // Enable the pair in one transaction without disabling other modules.
      _ = try await host.run("enable", ["ids":Array(ids), "approved":approved.merging(hashes) { _, hash in hash }])
    }
    if restoring { pendingChanges.formUnion(ids) }
    try await reload()
    guard ids.isSubset(of: enabledPackages.keys) && componentInfo(ids).isEmpty else {
      throw PluginFailure(message: label("Не удалось включить совместную работу.", "Couldn’t enable collaboration."))
    }
    return true
  }
  @objc func showHome() {
    if usesDownloads {
      openPlugin("atlas.library") { [self] in openHome() }
      return
    }
    guard libraryEnabled() || confirm(
      label("Запустить локальную службу для библиотеки?", "Start the local service for Library?"),
      label("Настроенный обмен возобновится. Автозапуск не изменится.",
            "Configured sync will resume. Startup settings stay unchanged."),
      label("Открыть библиотеку", "Open Library")) else { return }
    openHome()
  }
  @objc func openCanvas() {
    guard usesDownloads || libraryEnabled() || confirm(
      label("Запустить локальную службу для холста?", "Start the local service for Canvas?"),
      label("Откроется рабочая папка и возобновится настроенный обмен. Автозапуск не изменится.",
            "The workspace will open and configured sync will resume. Startup settings stay unchanged."),
      label("Открыть холст", "Open Canvas")) else { return }
    enableCanvas(openWorkspace)
  }
  func enableCanvas(_ open: @escaping () -> Void) {
    openPlugin("atlas.canvas", open: open)
  }
  private func openPlugin(_ id: String, open: @escaping () async throws -> Void) {
    performAction { [self] in
      do {
        try await reload()
        guard let plugin = await candidate(id) else {
          throw PluginFailure(message: feedNotice.isEmpty
            ? label("Плагин недоступен. Проверьте обновления.", "Plugin unavailable. Check for updates.")
            : feedNotice)
        }
        guard try await activate(plugin) else { return }
        try await open()
      } catch {
        showWindow(nil)
        throw error
      }
    }
  }
  @objc private func openReader() { openArtifacts() }
  func openArtifacts(_ id: String? = nil, importFile: Bool = false) {
    openPlugin("atlas.artifacts") { [self] in
      try await presentReader(id)
      if importFile { artifacts?.importHTML() }
    }
  }

  private func presentReader(_ id: String?) async throws {
    if let artifacts {
      artifacts.showWindow(nil)
      if let id { artifacts.load(id) }
      return
    }
    let code = try await host.run("artifactPanel")
    let next = ArtifactWindow(host: host)
    next.onClose = { [weak self] in
      self?.artifacts = nil
      if self?.window?.isVisible == true { self?.refresh() }
    }
    next.onCopy = openBoard
    next.manage = { [weak self] in self?.show(from:NSApp.keyWindow) }
    next.canvas = libraryEnabled() && canvasEnabled
    try next.start(code, id: id)
    artifacts = next
  }
  func showUpdates() {
    filters.selectItem(at: 4)
    search.stringValue = ""
    show(from: NSApp.keyWindow)
  }
  @objc private func checkUpdates() {
    if !usesDownloads { showUpdates() }
    checkFeed(manual: true)
  }
  func checkFeed(manual: Bool) {
    guard !checking else { return }
    checkedAtLaunch = true
    feedFailed = false
    feedNotice = label("Загружаю список плагинов…", "Loading plugins…")
    feedTask = Task {
      defer {
        feedTask = nil
        render()
      }
      do {
        let info = try await host.catalog()
        guard let feed = info.feed, feed.configured else {
          feedNotice = label("В этой версии можно установить только плагины из папки.",
                             "This build can only install plugins from a folder.")
          return
        }
        if !manual && !feed.expired && !feed.invalid && Date().timeIntervalSince1970 - feed.checked < 43200 {
          feedNotice = ""
          return
        }
        let stopped = try await downloads.refresh(host)
        feedNotice =
          stopped.isEmpty
          ? ""
          : label("Разработчик отозвал некоторые версии. Проверьте обновления.",
                  "Some releases were revoked. Check for updates.")
        do { try await reload(revoked: stopped) }
        catch { feedNotice = error.localizedDescription }
      } catch {
        feedFailed = true
        feedNotice = (catalog.feed?.checked ?? 0) > 0
          ? label("Не удалось обновить список. Показаны последние проверенные плагины.",
                  "Couldn’t refresh. Showing the last verified list.")
          : label("Не удалось получить список плагинов. Проверьте интернет и повторите.",
                  "Couldn’t load plugins. Check your connection and try again.")
        checkButton.toolTip = error.localizedDescription
      }
    }
    if window?.isVisible == true { render() }
  }
  private func renderUpdates() {
    guard let feed = catalog.feed else { return }
    let channel = NSButton(
      checkboxWithTitle: label("Бета плагинов", "Plugin beta"), target: self,
      action: #selector(beta(_:)))
    channel.state = feed.beta ? .on : .off
    let all = button(label("Обновить совместимые…", "Update compatible…"), #selector(update(_:)))
    all.isEnabled = feed.releases.contains { $0.compatible && $0.installed }
    let date =
      feed.checked > 0
      ? DateFormatter.localizedString(
        from: Date(timeIntervalSince1970: feed.checked), dateStyle: .short, timeStyle: .short)
      : label("Ещё не проверяли", "Not checked yet")
    row(label("Обновления плагинов", "Plugin updates"), date, [channel, all])
    for offer in feed.releases {
      let r = offer.release
      let m = r.manifest
      if !search.stringValue.isEmpty && !m.name.localizedCaseInsensitiveContains(search.stringValue)
      {
        continue
      }
      let action = button(
        offer.installed ? label("Обновить…", "Update…") : label("Скачать…", "Download…"),
        #selector(update(_:)), id: m.id)
      action.isEnabled = offer.compatible
      let size = ByteCountFormatter.string(fromByteCount: Int64(r.size), countStyle: .file)
      let installed = catalog.plugins.first { $0.installed && $0.manifest.id == m.id }
      let change = installed.map { $0.manifest.version + " → " } ?? ""
      let extra = m.permissions.filter { !(installed?.manifest.permissions.contains($0) ?? false) }
      let rights =
        extra.isEmpty
        ? label("Права прежние", "Same permissions")
        : label("Новые права · ", "New permissions · ") + extra.joined(separator: ", ")
      let hint =
        offer.compatible
        ? label("Без перезапуска Атласа", "No app restart")
        : label(
          "Недоступно · нужен совместимый Атлас от ", "Unavailable · requires compatible Atlas ")
          + r.minApp
      row(
        m.name + " · " + change + m.version, "\(size) · \(r.channel) · \(rights)\n" + hint, [action]
      )
    }
    let message =
      !feed.configured
      ? label(
        "В этой сборке нет ключей издателя. Локальные плагины доступны.",
        "No publisher keys in this build. Local plugins are available.")
      : feed.invalid || feed.expired
        ? label(
          "Каталог устарел или повреждён. Повторите проверку.",
          "Invalid or expired catalog. Check again.")
        : feed.releases.isEmpty
          ? label("Нет новых выпусков.", "No new releases.")
          : label("Установка не включает выключенные плагины.", "Disabled plugins stay disabled.")
    status.stringValue = feedNotice.isEmpty ? message : feedNotice
  }
  @objc private func beta(_ sender: NSButton) {
    performAction { [self] in
      _ = try await host.run("channel", ["beta": sender.state == .on])
      try await reload()
    }
  }
  @objc private func update(_ sender: NSButton) {
    guard !busy else { return }
    let id = sender.identifier?.rawValue ?? ""
    let offers =
      catalog.feed?.releases.filter {
        $0.compatible && (id.isEmpty ? $0.installed : $0.release.manifest.id == id)
      } ?? []
    guard !offers.isEmpty else { return }
    let ids = Set(offers.map { $0.release.manifest.id })
    guard canReplace(ids) else { return }
    let download = downloadSize(offers, ids: ids)
    var enable: [String] = []
    if usesDownloads, let offer = offers.first, !offer.installed {
      let plugin = offer.release.manifest
      let alert = NSAlert()
      alert.messageText = label("Установить «\(plugin.name)»?", "Install \(plugin.name)?")
      alert.informativeText = purpose(plugin) + "\n\n" + download
        + label("\n\nЕсли только скачать, плагин останется выключенным.", "\n\nDownload only keeps this plugin turned off.")
      alert.addButton(withTitle: label("Установить и включить", "Install and enable"))
      alert.addButton(withTitle: label("Только скачать", "Download only"))
      alert.addButton(withTitle: label("Отмена", "Cancel"))
      switch alert.runModal() {
      case .alertFirstButtonReturn: enable = [id]
      case .alertSecondButtonReturn: break
      default: return
      }
    } else {
      let summary = offers.map { $0.release.manifest.name + " · " + purpose($0.release.manifest) }
      guard confirm(label("Обновить плагины?", "Update plugins?"),
                    summary.joined(separator: "\n") + "\n\n" + download,
                    label("Установить", "Install")) else { return }
    }
    performAction { [self] in
      try await installReleases(offers, enable: enable)
      if let offer = offers.first, !offer.installed {
        let name = offer.release.manifest.name
        status.stringValue = enable.isEmpty
          ? label("«\(name)» установлен и выключен.", "\(name) was installed and is off.")
          : label("«\(name)» установлен и включён.", "\(name) was installed and is on.")
      } else {
        status.stringValue = label(
          "Обновление завершено. Ваши настройки сохранены.", "Updated. Your preferences were kept.")
      }
    }
  }
  @objc private func rollback(_ sender: NSMenuItem) {
    guard let id = sender.representedObject as? String else { return }
    guard canReplace([id]) else { return }
    guard
      confirm(
        label("Вернуть прежнюю версию?", "Restore previous release?"),
        catalog.plugins.first(where: { $0.manifest.id == id })?.manifest.name ?? "",
        label("Вернуть", "Restore"))
    else { return }
    performAction { [self] in
      if id == "atlas.library" { try await flushLibraries() }
      _ = try await host.run("rollback", ["id": id])
      try await reload()
    }
  }
  private func close(_ panel: PluginPanel) {
    panel.onClose = nil
    panel.dispose()
    panel.close()
  }

  func closePanel() {
    panels.values.forEach(close)
    panels.removeAll()
    bridge = nil
  }

  func canCloseEditor(in window:NSWindow?=nil) -> Bool {
    guard let editor=editors.values.first(where:{ window==nil || $0.ownerWindow===window }) else {return true}
    editor.requestDecision()
    return false
  }

  func windowShouldClose(_ sender:NSWindow)->Bool {canCloseEditor(in:sender)}

  func dismissEditors(in window:NSWindow) {
    for editor in Array(editors.values) where editor.ownerWindow===window {editor.closeEditor()}
  }

  func windowWillClose(_ notification:Notification) {
    if let closing=notification.object as? NSWindow {dismissEditors(in:closing)}
  }
}

// Only the trusted workspace can reach this API. Paths and approved hashes never come from the page.
extension PluginManager {
  private func setting(_ name:String) -> URL { state.appendingPathComponent(name+".json") }

  private func preferences(_ name:String) throws -> [String:Any] {
    let url = setting(name)
    guard FileManager.default.fileExists(atPath:url.path) else { return [:] }
    let info=try url.resourceValues(forKeys:[.isRegularFileKey,.isSymbolicLinkKey,.fileSizeKey])
    guard info.isSymbolicLink != true,info.isRegularFile == true,(info.fileSize ?? Int.max)<=65536,
          let fields=try JSONSerialization.jsonObject(with:Data(contentsOf:url)) as? [String:Any] else {
      throw PluginFailure(message:"Недоступны настройки \(name).")
    }
    return fields
  }

  private func writeSettings(_ fields:[String:Any], _ name:String) throws {
    let data=try JSONSerialization.data(withJSONObject:fields,options:[.sortedKeys])
    guard data.count <= 65536 else { throw PluginFailure(message:"Слишком большой набор настроек.") }
    try data.write(to:setting(name),options:.atomic)
  }

  private func layout(_ patch:[String:Any]) throws -> [String:Any] {
    var values=try preferences("workspace-layout")
    for (name,value) in patch {
      switch name {
      case "side": guard ["left","right"].contains(value as? String ?? "") else {throw invalidChoice}
      case "density": guard ["regular","dense"].contains(value as? String ?? "") else {throw invalidChoice}
      case "order":
        guard let keys=value as? [String], keys.count==5,Set(keys)==["folder","inbox","chat","work","screens"] else {throw invalidChoice}
      case "editors","shortcuts":
        guard let fields=value as? [String:String],fields.count<=256,fields.allSatisfy({
          !$0.key.isEmpty && $0.key.utf8.count<=220 && $0.value.utf8.count<=120 &&
          !["__proto__","constructor","prototype"].contains($0.key)
        }) else { throw invalidChoice }
      default: throw invalidChoice
      }
      values[name]=value
    }
    guard try JSONSerialization.data(withJSONObject:values).count<=65536 else {throw invalidChoice}
    return values
  }

  private var invalidChoice:PluginFailure { PluginFailure(message:"Выбор устарел. Обновите список плагинов.") }

  private func snapshot(_ catalog:PluginCatalog) throws -> [String:Any] {
    let installed=Set(catalog.plugins.map(\.manifest.id))
    let feed=(catalog.feed?.releases ?? []).filter { $0.compatible && usesDownloads }
    let packages=catalog.plugins + feed.filter{ !installed.contains($0.release.manifest.id) }.map(package)
    let rows = packages.map { p -> [String:Any] in
      let m=p.manifest,id=m.id, local=catalog.locals?[id], descriptor=local?.descriptor
      let perms=(descriptor?.actions.flatMap(\.permissions) ?? m.permissions) + (descriptor?.grantedNames ?? [])
      var row:[String:Any]=["id":id,"name":m.name,"panel":m.panel,"version":m.version,
        "enabled":p.enabled,"installed":p.installed,"local":local != nil,"permissions":Set(perms).sorted(),
        "trusted":local == nil && !catalog.sandbox && (p.installed || feed.contains{$0.release.manifest.id==id} || m.id.hasPrefix("atlas.")),
        "canRollback":local?.canRollback ?? (catalog.feed?.rollback.contains(id) == true),
        "busy":editors[id] != nil || (id=="atlas.artifacts" && artifacts?.writing==true),
        "cancellable":editors[id]?.saving==false]
      if let next=feed.first(where:{$0.installed && $0.release.manifest.id==id}) {
        row["update"]=next.release.manifest.version
        row["updatePermissions"]=next.release.manifest.permissions
      }
      if let editor=descriptor?.editor {row["editor"]=editor}
      if m.panel=="selection" {
        row["actions"]=m.commands.map { c -> [String:Any] in
          let entry=descriptor?.actions.first{$0.command==c.id}
          return ["command":c.id,"title":c.title,"places":entry?.places ?? ["panel"]]
        }
      }
      return row
    }
    return ["plugins":rows,"retained":catalog.retained,"layout":try preferences("workspace-layout"),
            "presets":starters.map { [$0.name,$0.modules,$0.sections] as [Any] },
            "mcpMode":try preferences("mcp")["mode"] as? String ?? "on-demand",
            "historyMiB":try preferences("history")["maxMiB"] as? Int ?? 512,
            "notice":catalog.errors.first ?? (localNotice.isEmpty ? feedNotice : localNotice)]
  }

  func workspaceRequest(_ body:[String:Any],window:NSWindow,
                        selection:@escaping @MainActor () async -> PluginTarget?) async throws -> [String:Any] {
    guard let action=body["action"] as? String else {throw invalidChoice}
    if action=="list" { return try await snapshot(host.catalog()) }
    guard !busy else {throw PluginFailure(message:"Дождитесь завершения операции с плагином.")}
    busy=true
    defer {
      busy=false
      if !queuedSwitches.isEmpty {change(queuedSwitches.removeFirst())}
      else if !links.isEmpty {show(from:nil,link:links.removeFirst())}
      else if !homeLinks.isEmpty {homeLinks.removeFirst()()}
    }
    let id=body["id"] as? String ?? ""
    catalog=try await host.catalog()
    loadedCatalog=true
    let current=catalog.plugins.first{$0.manifest.id==id}
    var extra:[String:Any]=[:]
    switch action {
    case "check":
      checkFeed(manual:true)
      await feedTask?.value
    case "history":
      guard let size=body["maxMiB"] as? Int,(16...16384).contains(size) else {throw invalidChoice}
      var history=try preferences("history")
      history["maxMiB"]=size
      try writeSettings(history,"history")
    case "mcp":
      guard let mode=body["mode"] as? String,["always","on-demand","app-only"].contains(mode) else {throw invalidChoice}
      try writeSettings(["mode":mode],"mcp")
    case "layout":
      guard let input=body["layout"] as? [String:Any] else {throw invalidChoice}
      try writeSettings(layout(input),"workspace-layout")
    case "choose","reload":
      var file:URL?
      if action=="reload",catalog.locals?[id] != nil,let path=try preferences("plugin-sources")[id] as? String {
        file=URL(fileURLWithPath:path)
      } else {
        file=try await LocalPlugin.choose(for:window)
      }
      if let chosen=file {
        let file=try LocalPlugin.source(chosen)
        let watch=chosen != file || (action=="reload" && watching[id] != nil)
        let local=try await host.localPreview(file)
        if action=="reload" && local.manifest.id != id {throw invalidChoice}
        let token=UUID().uuidString
        candidate=(token,file,local,watch)
        if action=="reload",let p=current,p.enabled,sameGrants(p,local) {
          try await commitLocal(token)
        } else {
          extra["preview"]=["token":token,"id":local.manifest.id,"name":local.manifest.name,
                            "version":local.manifest.version,"permissions":local.permissions] as [String:Any]
        }
      }
    case "install":
      guard let token=body["token"] as? String else {throw invalidChoice}
      try await commitLocal(token)
    case "installMissing":
      guard let ids=body["ids"] as? [String],!ids.isEmpty,ids.count<=256,Set(ids).count==ids.count,
            !catalog.sandbox else {throw invalidChoice}
      let existing=catalog.plugins.filter{ids.contains($0.manifest.id)}
      guard existing.allSatisfy({$0.installed || catalog.locals?[$0.manifest.id]==nil}) else {throw invalidChoice}
      let missing=Set(ids).subtracting(existing.map(\.manifest.id))
      let downloads=offers(for:missing)
      guard downloads.count==missing.count else {throw invalidChoice}
      let all=existing+downloads.map(package)
      guard all.allSatisfy({Set($0.manifest.dependencies).isSubset(of:Set(ids).union(enabledPackages.keys))})
      else {throw PluginFailure(message:"Сначала подключите зависимости расширений.")}
      let approved=Dictionary(uniqueKeysWithValues:all.map{($0.manifest.id,$0.hash)})
      try await installReleases(downloads,enable:[],select:enabledPackages.merging(approved){_,next in next})
    case "preset":
      guard let ids=body["ids"] as? [String],ids.count<=256,Set(ids).count==ids.count else {throw invalidChoice}
      let nextLayout=try (body["layout"] as? [String:Any]).map(layout)
      let disabled=Set(enabledPackages.keys).subtracting(ids)
      try await prepareDisable(disabled)
      if ids.isEmpty {
        _=try await host.run("disableAll")
        try await reload()
      } else {
        let available=catalog.plugins.filter{ids.contains($0.manifest.id)}
        let missing=Set(ids).subtracting(available.map(\.manifest.id))
        let downloads=offers(for:missing)
        guard downloads.count==missing.count else {throw invalidChoice}
        let approved=Dictionary(uniqueKeysWithValues:(available+downloads.map(package)).map{($0.manifest.id,$0.hash)})
        try await installReleases(downloads,enable:[],select:approved)
      }
      if let nextLayout {try writeSettings(nextLayout,"workspace-layout")}
    case "set":
      guard let p=current,p.installed,let enabled=body["enabled"] as? Bool else {throw invalidChoice}
      if enabled != p.enabled {
        if enabled {
          guard try await enable([id],selected:p) else {throw invalidChoice}
        } else {
          let disposition=body["disposition"] as? String
          if let editor=editors[id] {
            guard ["finish","cancel"].contains(disposition ?? ""), !editor.saving else {
              throw PluginFailure(message:"Сохраните или отмените правку в редакторе.")
            }
            if disposition=="finish" {try await editor.save()}
            editor.closeEditor()
          }
          if id=="atlas.artifacts" && disposition=="finish" {
            while artifacts?.writing==true {try await Task.sleep(nanoseconds:100_000_000)}
          }
          try await prepareDisable([id])
          _=try await host.run("disable",["id":id])
          pendingChanges.insert(id)
          try await reload()
        }
      }
    case "erase":
      guard catalog.retained.contains(id),current?.installed != true else {throw invalidChoice}
      _=try await host.run("erase",["id":id,"confirm":id])
      try await reload()
    case "remove":
      guard current?.installed==true,canRemove(id) else {throw PluginFailure(message:status.stringValue)}
      try await removePackages(id,erase:false)
      var paths=try preferences("plugin-sources")
      if paths.removeValue(forKey:id) != nil {try writeSettings(paths,"plugin-sources")}
    case "update":
      if let offer=catalog.feed?.releases.first(where:{$0.compatible && $0.release.manifest.id==id}) {
        if offer.installed {try await prepareDisable([id])}
        try await installReleases([offer],enable:offer.installed ? [] : [id])
      } else if let p=current,!p.installed {
        let plan=try await JSONDecoder().decode([PluginInfo].self,from:host.run("plan",["ids":[id]]))
        guard plan.count==1,plan.first?.hash==p.hash else {throw invalidChoice}
        _=try await host.run("enable",["ids":[id],"approved":[id:p.hash]] as [String:Any])
        try await reload()
      } else {throw invalidChoice}
    case "rollback":
      guard current?.installed==true else {throw invalidChoice}
      try await prepareDisable([id])
      _=try await host.run("rollback",["id":id])
      watching.removeValue(forKey:id)
      try await reload()
    case "run":
      guard let plugin=current,plugin.enabled,let command=body["command"] as? String,
            plugin.manifest.commands.contains(where:{$0.id==command}) else {throw invalidChoice}
      if let result=try await invokeExtension(plugin,command,window:window,selection:selection) {extra["output"]=result}
    default: throw invalidChoice
    }
    if action != "run" && action != "choose" {workspaceChanged()}
    return try snapshot(catalog).merging(extra){_,value in value}
  }
}

extension PluginManager {
  private func sameGrants(_ current:PluginInfo,_ local:LocalPlugin) -> Bool {
    guard let settings=catalog.locals?[current.manifest.id],
          current.manifest.name==local.manifest.name,
          current.manifest.dependencies==local.manifest.dependencies, current.manifest.id==local.manifest.id,
          current.manifest.commands.map(\.id)==local.manifest.commands.map(\.id),
          current.manifest.permissions==local.manifest.permissions else {return false}
    if let approved=settings.descriptor,let next=local.descriptor {return approved.matchesPermissions(next)}
    return settings.descriptor==nil && local.descriptor==nil
  }

  private func commitLocal(_ token:String) async throws {
    guard let (pending,url,plugin,watch)=candidate,token==pending else {throw invalidChoice}
    candidate=nil
    try await installLocal(plugin,from:url,watch:watch)
  }

  func installLocal(_ plugin:LocalPlugin,from url:URL,watch:Bool) async throws {
    guard let approval=plugin.approval else {throw invalidChoice}
    let id=plugin.manifest.id
    guard editors[id]==nil else {throw PluginFailure(message:"Сначала сохраните и закройте редактор.")}
    try await LocalPluginView(plugin).probe()
    _=try await host.run("localInstall",["path":url.path,"approval":approval])
    var known=try preferences("plugin-sources")
    known[id]=url.path
    try writeSettings(known,"plugin-sources")
    pendingChanges.insert(id)
    try await reload()
    localNotice=""
    watching[id]=watch ? LocalFolderWatch(source:url) { [weak self] in self?.rebuilt(id) } : nil
  }

  private func rebuilt(_ id:String) {
    guard let watcher=watching[id] else {return}
    if busy {watcher.schedule();return}
    guard editors[id]==nil else {
      localNotice="Закройте редактор, чтобы применить новую сборку."
      workspaceChanged()
      return
    }
    busy=true
    Task { @MainActor in
      defer {busy=false}
      do {
        let local=try await host.localPreview(watcher.source)
        let latest=try await host.catalog()
        guard watching[id]===watcher,let p=latest.plugins.first(where:{$0.manifest.id==id && $0.enabled}) else {return}
        guard sameGrants(p,local),latest.locals?[id]?.descriptor==catalog.locals?[id]?.descriptor else {
          throw PluginFailure(message:"Состав команд или права изменились. Проверьте пакет вручную.")
        }
        guard local.sha256 != p.hash else {return}
        try await installLocal(local,from:watcher.source,watch:true)
        localNotice="Обновлён локальный плагин «\(local.manifest.name)»."
      } catch {
        localNotice="Проверка обновления «\(id)» не прошла. \(error.localizedDescription)"
      }
      status.stringValue=localNotice
      workspaceChanged()
    }
  }

  func editElement(id:String,command:String,window:NSWindow,name:String,text:String,revision:Int64,
                   attached:@escaping () -> Bool,save:@escaping (String) async throws -> Void) async throws {
    guard !busy,editors[id]==nil,canCloseEditor(in:window) else {
      throw PluginFailure(message:"Сначала завершите редактирование открытого файла.")
    }
    busy=true
    defer {busy=false}
    let current=try await host.catalog()
    guard let p=current.plugins.first(where:{$0.enabled && $0.manifest.id==id}),
          current.locals?[id]?.descriptor?.actions.contains(where:{$0.command==command && $0.result=="document"})==true else {
      throw invalidChoice
    }
    let editor=try await LocalPluginView(host.currentExtension(id,p.hash))
    try await editor.open(name:name,text:text,revision:revision,in:window,validate:{ [host] in
      _=try await host.currentExtension(id,p.hash)
      guard attached() else {throw PluginFailure(message:"Сменился документ. Правка не записана.")}
    },write:save)
    register(editor,id:id)
  }

  private func register(_ editor:LocalPluginView,id:String) {
    editors[id]=editor
    editor.closed={ [weak self] in
      self?.editors.removeValue(forKey:id)
      self?.watching[id]?.schedule()
      self?.workspaceChanged()
    }
    workspaceChanged()
  }

  private func invokeExtension(_ p:PluginInfo,_ command:String,window:NSWindow,
                               selection:@escaping @MainActor () async -> PluginTarget?) async throws -> String? {
    let id=p.manifest.id
    let entry=catalog.locals?[id]?.descriptor?.actions.first{$0.command==command}
    if entry?.result=="document" {
      let plugin=try await host.currentExtension(id,p.hash)
      guard let ext=plugin.descriptor?.editor?["extension"],editors[id]==nil,canCloseEditor(in:window) else {
        throw PluginFailure(message:"Сначала завершите редактирование открытого файла.")
      }
      let picker=NSOpenPanel()
      picker.allowedContentTypes=[UTType(filenameExtension:ext) ?? .plainText]
      picker.allowsMultipleSelection=false
      picker.message="Открыть файл ."+ext+" · "+p.manifest.name
      guard await picker.beginSheetModal(for:window) == .OK,let url=picker.url else {return nil}
      let editor=LocalPluginView(plugin)
      try await editor.edit(url,in:window) { [host] in _=try await host.currentExtension(id,p.hash) }
      register(editor,id:id)
      return nil
    }
    guard let target=await selection() else {throw PluginFailure(message:"Выберите экран на личной доске.")}
    if entry?.result=="text" {
      let plugin=try await host.currentExtension(id,p.hash)
      let view=LocalPluginView(plugin)
      try await view.load()
      let data=try await host.run("inspect",target.fields)
      guard let input=try JSONSerialization.jsonObject(with:data) as? [String:Any], await selection()==target else {throw invalidChoice}
      let text=try await view.execute(command,input)
      _=try await host.currentExtension(id,p.hash)
      _=try await host.run("inspect",target.fields)
      guard await selection()==target else {throw invalidChoice}
      return text
    }
    try await openPanel(id, command:command, target:target)
    return nil
  }

  @objc private func addLocalPackage() {
    guard let window else {return}
    performAction { [self] in
      guard let chosen=try await LocalPlugin.choose(for:window) else {return}
      let url=try LocalPlugin.source(chosen)
      let local=try await host.localPreview(url)
      let token=UUID().uuidString
      candidate=(token,url,local,url != chosen)
      guard confirm("Подключить локальный плагин?",local.manifest.name+" · "+local.manifest.version+"\n"+local.permissions.joined(separator:", "),"Подключить") else {
        candidate=nil
        return
      }
      try await commitLocal(token)
      starting=false
      render()
    }
  }
}
