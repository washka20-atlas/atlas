import AppKit

private final class PluginListClip: NSClipView {
  override var isFlipped: Bool { true }
}

@MainActor
final class PluginManager: NSWindowController, NSSearchFieldDelegate {
  private let host: PluginHost
  private let state: URL
  private let label: (String, String) -> String
  private let libraryAvailable: Bool
  private let librarySize: Int64
  var libraryEnabled: () -> Bool = { false }
  var setLibrary: (Bool) -> Void = { _ in }
  var recover: () -> Void = {}
  var selectedScreen: (@MainActor () async -> PluginTarget?)?
  private var catalog = PluginCatalog(plugins: [], errors: [], sandbox: false, retained: [])
  private var panel: PluginPanel?
  private(set) var artifacts: ArtifactWindow?
  var openBoard: ((String) -> Void)?
  var openWorkspace: () -> Void = {}
  var openHome: () -> Void = {}
  var flushLibraries: () async throws -> Void = {}
  var flushCommands: ([String]) async throws -> Void = { _ in }
  var hasWindows: () -> Bool = { false }
  var checkServices: ([String]) async throws -> Void = { _ in }
  var applyPlugins: ([String]) async throws -> Void = { _ in }
  private var pendingChanges = Set<String>()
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
  private var checking = false
  private var feedNotice = ""
  private let search = NSSearchField()
  private let filters = NSPopUpButton()
  private let presets = NSPopUpButton()
  private let rows = NSStackView()
  private let status = NSTextField(wrappingLabelWithString: "")
  private(set) var busy = false
  private var queuedSwitches: [PluginInfo] = []
  private var links: [PluginLink] = []
  private weak var opener: NSWindow?
  private weak var responder: NSResponder?

  init(binaries: URL, state: URL, label: @escaping (String, String) -> String) {
    self.label = label
    self.state = state
    host = PluginHost(binaries: binaries, state: state)
    let binary = binaries.appendingPathComponent("atlas-host")
    libraryAvailable =
      FileManager.default.isExecutableFile(atPath: binary.path)
      && FileManager.default.isExecutableFile(
        atPath: binaries.appendingPathComponent("atlas-core").path)
    librarySize = Int64((try? binary.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0)
    let win = NSWindow(
      contentRect: NSRect(x: 0, y: 0, width: 770, height: 600),
      styleMask: [.titled, .closable, .resizable, .miniaturizable], backing: .buffered, defer: false
    )
    super.init(window: win)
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
    let top = NSStackView(views: [title, NSView(), presets])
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
    let tools = NSStackView(views: [
      search, filters, button(label("Обновить", "Refresh"), #selector(refresh)),
      button(label("Проверить GitHub", "Check GitHub"), #selector(checkUpdates)),
    ])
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
    for child in [top, tools, scroll, status, bottom] as [NSView] {
      root.addArrangedSubview(child)
      child.widthAnchor.constraint(equalTo: root.widthAnchor).isActive = true
    }
  }

  required init?(coder: NSCoder) { fatalError() }

  private func button(_ title: String, _ action: Selector, id: String = "") -> NSButton {
    let control = NSButton(title: title, target: self, action: action)
    control.identifier = NSUserInterfaceItemIdentifier(id)
    return control
  }

  func show(from source: NSWindow?, link: PluginLink? = nil) {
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
      if let link {
        guard let plugin = catalog.plugins.first(where: { $0.manifest.id == link.id }),
          plugin.manifest.panel == "selection",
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
          guard try await enable([link.id], context: detail) else {
            cancelLink()
            return
          }
        } else if !confirm(plugin.manifest.name, detail, label("Открыть", "Open")) {
          cancelLink()
          return
        }
        try openPanel(link.id, command: link.command, target: link.target)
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

  private func performAction(_ body: @escaping () async throws -> Void) {
    guard !busy else { return }
    busy = true
    Task { @MainActor in
      defer {
        busy = false
        if !queuedSwitches.isEmpty { change(queuedSwitches.removeFirst()) }
        else if !links.isEmpty { show(from: nil, link: links.removeFirst()) }
      }
      do { try await body() } catch {
        status.stringValue = pendingChanges.isEmpty ? error.localizedDescription :
          label("Окна обновлены не полностью. Нажмите «Обновить». ", "Some windows are out of date. Click Refresh. ") + error.localizedDescription
      }
    }
  }

  private func reload(revoked: [String] = [], openingLink:Bool = false) async throws {
    let before = enabledPackages
    pendingChanges.formUnion(revoked)
    defer { retryPendingChanges() }
    catalog = try await host.catalog()
    let after = enabledPackages
    if loadedCatalog {
      pendingChanges.formUnion(Set(before.keys).union(after.keys).filter { before[$0] != after[$0] })
    }
    loadedCatalog = true
    defer { render() }
    if let panel, let id=panel.pluginID, !openingLink {
      panel.updateAvailability(catalog.plugins.first { $0.manifest.id==id && $0.enabled })
    }
    artifacts?.canvas = libraryEnabled() && canvasEnabled
    if !artifactsEnabled { await artifacts?.pause() }
    if libraryEnabled() && !pendingChanges.isEmpty {
      try await applyPlugins(Array(pendingChanges))
    }
    if let artifacts, artifactsEnabled && artifacts.paused {
      try artifacts.resume(try await host.run("artifactPanel"))
    }
    pendingChanges.removeAll()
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
    let deps =
      m.dependencies.isEmpty ? label("нет", "none") : m.dependencies.joined(separator: ", ")
    let rights: String
    switch m.panel {
    case "service":
      switch m.id {
      case "atlas.discussions": rights=label("Ветки, заметки и метки на холсте", "Threads, notes and canvas pins")
      case "atlas.tasks": rights=label("История ответов и согласования", "Saved replies and decisions")
      case "atlas.assistants": rights=label("Запуск разрешённых моделей", "Run approved models")
      case "atlas.backups": rights=label("Личные копии проектов на этом Mac", "Personal backups on this Mac")
      case "atlas.notifications": rights=label("Системные уведомления", "System notifications")
      case "atlas.tools": rights=label("Доступ к CLI, MCP и выбранным файлам", "CLI, MCP and selected files")
      case "atlas.lessons": rights=label("Знакомство с холстом и уроки", "Introduction and lessons")
      case "atlas.diagnostics": rights=label("Локальный журнал диагностики", "Local diagnostic log")
      case "atlas.team": rights=label("Обмен правками в общих проектах", "Sync shared projects")
      default: rights=m.permissions.joined(separator:", ")
      }
    case "library": rights=label("Чтение списка документов", "Read document list")
    case "canvas": rights=label("Камера, жесты и кадры","Camera, gestures and frames")
    case "document": rights=label("Просмотр личных HTML", "View personal HTML")
    default: rights=label("Чтение выделения", "Read selection")
    }
    return rights + " · \(m.version) · \(size)" + (m.dependencies.isEmpty ? "" :
      label(" · Требуется ", " · Requires ") + deps)
  }

  @objc private func render() {
    let offset=scroll.contentView.bounds.origin
    let focused=(window?.firstResponder as? NSSwitch)?.identifier
    defer {
      window?.contentView?.layoutSubtreeIfNeeded()
      scroll.contentView.scroll(to:scroll.contentView.constrainBoundsRect(
        NSRect(origin:offset,size:scroll.contentView.bounds.size)).origin)
      scroll.reflectScrolledClipView(scroll.contentView)
      if let focused,let control=rows.arrangedSubviews.flatMap(\.subviews).first(where:{$0.identifier==focused}) {
        window?.makeFirstResponder(control)
      }
    }
    rows.arrangedSubviews.forEach { $0.removeFromSuperview() }
    if filters.indexOfSelectedItem == 4 {
      renderUpdates()
      return
    }
    let active = libraryEnabled()
    let library = label("Локальная служба", "Local service")
    if matches(library + " HTML", true, active) && (!active || !hasWindows()) {
      let toggle = button(
        active ? label("Выключить…", "Disable…") : label("Включить", "Enable"),
        #selector(toggleLibrary))
      toggle.isEnabled = libraryAvailable
      let size = ByteCountFormatter.string(fromByteCount: librarySize, countStyle: .file)
      row(
        library,
        libraryAvailable
          ? label(
            "Встроенная служба · \(size) · Личные и общие проекты\nНе требует сетевых модулей",
            "Built-in service · \(size) · Personal and shared projects\nNetwork modules optional")
          : label("Служба недоступна", "Service unavailable"), [toggle])
    }
    let primary=["atlas.library","atlas.canvas","atlas.artifacts"]
    let sorted=catalog.plugins.sorted {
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
      row(p.enabled ? m.name : "\(m.name) · \(state)", details(p), controls)
    }
    for id in catalog.retained where filters.indexOfSelectedItem == 0 && matches(id, false, false) {
      let menu = NSPopUpButton(frame: .zero, pullsDown: true)
      menu.addItem(withTitle: label("Данные", "Data"))
      menu.menu?.addItem(
        buttonItem(label("Удалить данные…", "Delete data…"), #selector(erase(_:)), id))
      row(
        id, label("Данные сохранены. Пакет недоступен.", "Data retained. Package unavailable."),
        [menu])
    }
    if rows.arrangedSubviews.isEmpty {
      row(
        label("Нет подходящих плагинов", "No matching plugins"),
        label("Проверьте фильтр и папку пакетов.", "Check filters or the package folder."), [])
    }
    let totals=label("Включено \(enabledPackages.count) из \(catalog.plugins.filter(\.installed).count)",
                     "\(enabledPackages.count) of \(catalog.plugins.filter(\.installed).count) enabled")
    let hint =
      catalog.sandbox
      ? label(
        "Тестовый профиль · Разрешены неподписанные примеры",
        "Test profile · Unsigned examples allowed")
      : totals + label(" · Переключение сохраняет открытые окна.", " · Switching keeps your windows open.")
    let count = catalog.feed?.releases.count ?? 0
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

  private func enable(_ ids: [String], context: String? = nil, selected:PluginInfo? = nil) async throws -> Bool {
    let plan = try await JSONDecoder().decode(
      [PluginInfo].self, from: host.run("plan", ["ids": ids]))
    let changes = plan.filter { !$0.enabled }
    if changes.isEmpty { return true }
    let summary = changes.map { $0.manifest.name + "\n" + details($0) }.joined(separator: "\n\n")
    let direct = changes.count==1 && selected?.installed==true && selected?.hash==changes[0].hash
      && selected?.manifest.id==changes[0].manifest.id
    guard direct || confirm(
        label("Подключить плагины?", "Enable plugins?"),
        (catalog.sandbox ? label("Только тестовый профиль\n\n", "Test profile only\n\n") : "")
          + (context.map { $0 + "\n\n" } ?? "") + summary,
        label("Подключить", "Enable"))
    else { return false }
    let approved = Dictionary(uniqueKeysWithValues: changes.map { ($0.manifest.id, $0.hash) })
    _ = try await host.run("enable", ["ids": ids, "approved": approved])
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
      if item.enabled {
        try await prepareDisable([id])
        _ = try await host.run("disable", ["id": id])
        pendingChanges.insert(id)
        try await reload()
        completed=true
      } else {
        completed = try await enable([id],selected:item)
      }
    }
  }

  @objc private func remove(_ sender: NSMenuItem) {
    guard let id = sender.representedObject as? String,
      confirm(
        label("Удалить пакет \(id)?", "Remove \(id)?"),
        label(
          "Данные сохранятся. Пакет можно вернуть из каталога.",
          "Data is kept. Reinstall from the catalog at any time."),
        label("Удалить пакет", "Remove package"), destructive: true)
    else { return }
    performAction { [self] in
      try await prepareDisable([id])
      _ = try await host.run("remove", ["id": id])
      pendingChanges.insert(id)
      try await reload()
    }
  }

  @objc private func erase(_ sender: NSMenuItem) {
    guard let id = sender.representedObject as? String,
      confirm(
        label("Удалить данные \(id)?", "Delete \(id) data?"),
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
    guard !busy, confirm(
      label("Выключить все плагины?", "Disable all plugins?"),
      label("Открытые окна останутся на месте. Чтобы продолжить, включите нужные плагины.",
            "Open windows stay in place. Enable the plugins you need to continue."),
      label("Выключить", "Disable"),destructive:true) else { return }
    performAction { [self] in
      try await prepareDisable(Set(enabledPackages.keys))
      _ = try await host.run("disableAll")
      pendingChanges.formUnion(enabledPackages.keys)
      try await reload()
      if !hasWindows() { setLibrary(false); libraryChanged(false); render() }
    }
  }

  @objc private func preset() {
    let choice = presets.indexOfSelectedItem
    presets.selectItem(at: 0)
    if choice == 1 {
      disableAll()
      return
    }
    guard choice > 1, libraryAvailable else { return }
    performAction { [self] in
      if choice == 2 {
        guard let library = catalog.plugins.first(where: { $0.manifest.id == "atlas.library" }) else {
          throw PluginFailure(message: label("Пакет библиотеки недоступен.", "Library package unavailable."))
        }
        guard
          confirm(
            label("Оставить только библиотеку?", "Use library only?"),
            label(
              "Останутся библиотека и локальная служба. Данные сохранятся.",
              "Only Library and the local service will run. Data is kept.") + "\n\n" + details(library),
            label("Применить", "Apply"))
        else { return }
        try await prepareDisable(Set(enabledPackages.keys).subtracting(["atlas.library"]))
        _ = try await host.run("enable", ["ids": ["atlas.library"], "only": true,
                                         "approved": ["atlas.library":library.hash]])
        pendingChanges.formUnion(enabledPackages.keys.filter{$0 != "atlas.library"})
      } else {
        let ids = catalog.plugins.map { $0.manifest.id }
        guard !ids.isEmpty else {
          throw PluginFailure(message: label("Нет доступных панелей.", "No panels available."))
        }
        guard try await enable(ids) else { return }
      }
      if !libraryEnabled() { setLibrary(true) }
      try await reload()
    }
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
      guard let current = await selectedScreen?() else {
        throw PluginFailure(
          message: label(
            "Сначала выберите экран личного документа.", "Select a personal screen first."))
      }
      try openPanel(values[0], command: values[1], target: current)
    }
  }

  private func openPanel(_ id: String, command: String, target: PluginTarget) throws {
    guard let plugin = catalog.plugins.first(where: { $0.manifest.id == id && $0.enabled }) else {
      throw PluginFailure(message: label("Плагин выключен.", "Plugin disabled."))
    }
    closePanel()
    let next = PluginPanel(host: host)
    panel = next
    next.onApplied = { [weak self] in
      guard let self, let index = self.catalog.plugins.firstIndex(where: { $0.manifest.id == id })
      else { return }
      self.catalog.plugins[index].hasData = true
      self.render()
    }
    next.onClose = { [weak self] in self?.restoreFocus() }
    next.present(plugin, command: command, target: target)
  }

  func libraryChanged(_ enabled: Bool) { artifacts?.canvas = enabled && canvasEnabled }

  func panelCode(library: Bool) async throws -> PluginCode {
    try await JSONDecoder().decode(PluginCode.self, from: host.run(library ? "libraryPanel" : "canvasPanel"))
  }
  @objc private func showHome() {
    guard libraryEnabled() || confirm(
      label("Запустить локальную службу для библиотеки?", "Start the local service for Library?"),
      label("Настроенный обмен возобновится. Автозапуск не изменится.",
            "Configured sync will resume. Startup settings stay unchanged."),
      label("Открыть библиотеку", "Open Library")) else { return }
    openHome()
  }
  @objc func openCanvas() {
    guard libraryEnabled() || confirm(
      label("Запустить локальную службу для холста?", "Start the local service for Canvas?"),
      label("Откроется рабочая папка и возобновится настроенный обмен. Автозапуск не изменится.",
            "The workspace will open and configured sync will resume. Startup settings stay unchanged."),
      label("Открыть холст", "Open Canvas")) else { return }
    enableCanvas(openWorkspace)
  }
  func enableCanvas(_ open: @escaping () -> Void) {
    performAction { [self] in
      do {
        try await reload()
        if !canvasEnabled {
          guard try await enable(["atlas.canvas"]) else { return }
        }
        open()
      } catch {
        showWindow(nil)
        throw error
      }
    }
  }
  @objc private func openReader() { openArtifacts() }
  func openArtifacts(_ id: String? = nil, importFile: Bool = false) {
    performAction { [self] in
      do {
        try await reload()
        if !catalog.plugins.contains(where: { $0.manifest.id == "atlas.artifacts" && $0.enabled }) {
          guard try await enable(["atlas.artifacts"]) else { return }
        }
        try await presentReader(id)
        if importFile { artifacts?.importHTML() }
      } catch {
        showWindow(nil)
        throw error
      }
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
    showUpdates()
    checkFeed(manual: true)
  }
  func checkFeed(manual: Bool) {
    guard !checking else { return }
    checking = true
    Task {
      defer {
        checking = false
        render()
      }
      do {
        let info = try await host.catalog()
        guard let feed = info.feed, feed.configured else { return }
        if !manual && Date().timeIntervalSince1970 - feed.checked < 43200 { return }
        feedNotice = label("Проверяю GitHub…", "Checking GitHub…")
        if window?.isVisible == true { render() }
        let stopped = try await PluginDownloads(state: state).refresh(host)
        feedNotice =
          stopped.isEmpty
          ? ""
          : label("Отозваны выпуски · ", "Revoked releases · ") + stopped.joined(separator: ", ")
        try await reload(revoked: stopped)
      } catch {
        feedNotice = label(
          "Проверка не удалась. Сохранён последний проверенный список.",
          "Check failed. Keeping the last verified list.")
      }
    }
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
    let id = sender.identifier?.rawValue ?? ""
    let offers =
      catalog.feed?.releases.filter {
        $0.compatible && (id.isEmpty ? $0.installed : $0.release.manifest.id == id)
      } ?? []
    guard !offers.isEmpty else { return }
    let ids = offers.map { $0.release.manifest.id }
    if (ids.contains("atlas.canvas") && canvasCount()>0)
      || (ids.contains("atlas.artifacts") && artifacts != nil)
      || (ids.contains("atlas.selection") && panel?.window?.isVisible == true)
    {
      status.stringValue = label(
        "Закройте окно этого плагина и повторите обновление. Ввод сохранён в открытом окне.",
        "Close this plugin and retry. Live input is still in the open window.")
      return
    }
    let summary = offers.map {
      $0.release.manifest.name + " " + $0.release.manifest.version + " · "
        + $0.release.manifest.permissions.joined(separator: ", ")
    }.joined(separator: "\n")
    let size = offers.reduce(Int64(0)) { $0 + Int64($1.release.size) }
    guard
      confirm(
        label("Установить без перезапуска?", "Install without restarting?"),
        summary + "\n" + ByteCountFormatter.string(fromByteCount: size, countStyle: .file),
        label("Установить", "Install"))
    else { return }
    performAction { [self] in
      status.stringValue = label("Проверяю пакеты…", "Checking packages…")
      for offer in offers { try await PluginDownloads(state: state).stage(offer, host: host) }
      let approved = Dictionary(
        uniqueKeysWithValues: offers.map { ($0.release.manifest.id, $0.release.sha256) })
      if ids.contains("atlas.library") { try await flushLibraries() }
      _ = try await host.run("update", ["approved": approved])
      filters.selectItem(at: 0)
      try await reload()
      status.stringValue = label(
        "Установлено. Прежние настройки сохранены.", "Installed. Previous preferences retained.")
    }
  }
  @objc private func rollback(_ sender: NSMenuItem) {
    guard let id = sender.representedObject as? String else { return }
    if (id == "atlas.canvas" && canvasCount()>0)
      || (id == "atlas.artifacts" && artifacts != nil)
      || (id == "atlas.selection" && panel?.window?.isVisible == true)
    {
      status.stringValue = label("Сначала закройте окно плагина.", "Close the plugin window first.")
      return
    }
    guard
      confirm(
        label("Вернуть прежний выпуск?", "Restore previous release?"), id,
        label("Вернуть", "Restore"))
    else { return }
    performAction { [self] in
      if id == "atlas.library" { try await flushLibraries() }
      _ = try await host.run("rollback", ["id": id])
      try await reload()
    }
  }
  func closePanel() {
    panel?.onClose = nil
    panel?.dispose()
    panel?.close()
    panel = nil
  }
}
