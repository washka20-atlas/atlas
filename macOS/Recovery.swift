import AppKit
import UniformTypeIdentifiers

// This window must also work when the library host is unavailable.
final class RecoveryWindow: NSWindowController {
    static let manualStart = "AtlasManualLibraryStart"
    private struct Screen: Decodable { let index: Int; let id: String?; let title: String }
    private struct Document: Decodable {
        let id: String
        let revision: Int64
        let title: String
        let screens: [Screen]
    }

    private let state: URL
    private let core: URL
    var prepareRecovery: (@MainActor () async throws -> Void)?
    private let launch: () -> Void
    private let label: (String, String) -> String
    private let testing: Bool
    private var documents: [Document] = []
    private let boards = NSPopUpButton()
    private let screens = NSPopUpButton()
    private let status = NSTextField(wrappingLabelWithString: "")
    private let export = NSButton()
    private let refresh = NSButton()
    var manage: (() -> Void)?
    var selection: PluginTarget? {
        guard documents.indices.contains(boards.indexOfSelectedItem) else { return nil }
        let doc = documents[boards.indexOfSelectedItem]
        guard doc.screens.indices.contains(screens.indexOfSelectedItem),
              let id = doc.screens[screens.indexOfSelectedItem].id else { return nil }
        return PluginTarget(["document":doc.id,"screen":id,"revision":doc.revision])
    }

    init(state: URL, binaries: URL, testing: Bool, label: @escaping (String, String) -> String, launch: @escaping () -> Void) {
        self.state = state
        self.core = binaries.appendingPathComponent("atlas-core")
        self.testing = testing
        self.label = label
        self.launch = launch
        let win = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 560, height: 410),
                           styleMask: [.titled, .closable, .miniaturizable], backing: .buffered, defer: false)
        super.init(window: win)
        win.isReleasedWhenClosed = false
        win.title = label("Плагины и восстановление", "Plugins and Recovery")
        win.center()
        let stack = NSStackView()
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 12
        stack.translatesAutoresizingMaskIntoConstraints = false
        let view = win.contentView!
        view.addSubview(stack)
        NSLayoutConstraint.activate([stack.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 28),
                                     stack.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -28),
                                     stack.topAnchor.constraint(equalTo: view.topAnchor, constant: 24)])
        func heading(_ title: String) {
            let field = NSTextField(labelWithString: title)
            field.font = .systemFont(ofSize: 18, weight: .semibold)
            stack.addArrangedSubview(field)
        }
        heading(label("При запуске Атласа", "When Atlas starts"))
        let enabled = NSButton(checkboxWithTitle: label("Открывать библиотеку при запуске", "Open the library on launch"),
                               target: self, action: #selector(startup(_:)))
        let open = NSButton(title: label("Открыть библиотеку", "Open Library"), target: self, action: #selector(openLibrary))
        open.isEnabled = FileManager.default.isExecutableFile(atPath: core.path)
        enabled.state = open.isEnabled && (testing || !UserDefaults.standard.bool(forKey: Self.manualStart)) ? .on : .off
        enabled.isEnabled = open.isEnabled
        let manager = NSButton(title: label("Плагины…","Plugins…"), target:self, action:#selector(showPlugins))
        stack.addArrangedSubview(NSStackView(views: [enabled, open, manager]))
        let detail = NSTextField(wrappingLabelWithString: open.isEnabled
            ? label("Если выключить автозапуск, при следующем входе откроется менеджер плагинов.", "Turn off automatic launch to start with the plugin manager.")
            : label("Служба библиотеки недоступна. Можно сохранить HTML отдельно.", "Library service unavailable. You can still save HTML."))
        stack.addArrangedSubview(detail)
        stack.setCustomSpacing(24, after: detail)
        heading(label("Восстановление экрана", "Recover a screen"))
        for (box, title) in [(boards, label("Личный документ", "Personal document")), (screens, label("Экран", "Screen"))] {
            box.setAccessibilityLabel(title)
            box.cell?.lineBreakMode = .byTruncatingTail
            box.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
            stack.addArrangedSubview(box)
            box.widthAnchor.constraint(equalTo: stack.widthAnchor).isActive = true
        }
        boards.target = self
        boards.action = #selector(selectBoard)
        export.title = label("Сохранить HTML…", "Save HTML…")
        export.target = self
        export.action = #selector(save)
        refresh.title = label("Обновить список", "Refresh")
        refresh.target = self
        refresh.action = #selector(load)
        let copies = NSButton(title: label("Резервные копии", "Show Backups"), target: self, action: #selector(backups))
        stack.addArrangedSubview(NSStackView(views: [export, refresh, copies]))
        if FileManager.default.fileExists(atPath: state.appendingPathComponent("Upgrade-0.5.0/library.sqlite3").path) {
            let restore = NSButton(title: label("Извлечь копию до обновления…", "Extract pre-upgrade copy…"),
                                   target: self, action: #selector(extractProfile(_:)))
            stack.addArrangedSubview(restore)
        }
        stack.addArrangedSubview(status)
        for hint in [detail, status] {
            hint.textColor = .secondaryLabelColor
            hint.widthAnchor.constraint(equalTo: stack.widthAnchor).isActive = true
        }
        load()
    }

    required init?(coder: NSCoder) { fatalError() }

    @objc private func startup(_ box: NSButton) {
        if !testing { UserDefaults.standard.set(box.state == .off, forKey: Self.manualStart) }
    }

    @objc private func openLibrary() { launch() }
    @objc private func showPlugins() { manage?() }

    @objc private func backups() {
        let folder = state.appendingPathComponent("Backups", isDirectory: true)
        if !FileManager.default.fileExists(atPath: folder.path) || !NSWorkspace.shared.open(folder) {
            status.stringValue = label("Папка резервных копий недоступна.", "Backup folder unavailable.")
        }
    }

    @objc private func extractProfile(_ button: NSButton) {
        guard let window else { return }
        let panel = NSOpenPanel()
        panel.canChooseFiles = false
        panel.canChooseDirectories = true
        panel.canCreateDirectories = true
        panel.prompt = label("Извлечь", "Extract")
        panel.message = label("Выберите личную папку для копии проектов и очередей. Текущая библиотека останется без изменений.",
                              "Choose a private location for the projects and queues. Your current library will stay unchanged.")
        panel.beginSheetModal(for: window) { [self] answer in
            guard answer == .OK, let folder = panel.url else { return }
            let output = folder.appendingPathComponent("Atlas-0.4.x", isDirectory: true)
            let task = Process()
            task.executableURL = core
            task.arguments = [state.appendingPathComponent("library.sqlite3").path, "recover-profile", output.path]
            task.terminationHandler = { process in
                DispatchQueue.main.async {
                    button.isEnabled = true
                    if process.terminationStatus == 0 {
                        self.status.stringValue = self.label("Копия сохранена отдельно.", "Saved a separate copy.")
                        NSWorkspace.shared.activateFileViewerSelecting([output])
                    } else {
                        self.status.stringValue = self.label("Копия не извлечена. Проверьте место и выберите папку без Atlas-0.4.x.",
                                                           "Extraction failed. Check free space and choose a folder without Atlas-0.4.x.")
                    }
                }
            }
            Task { @MainActor in
                do {
                    button.isEnabled = false
                    status.stringValue = label("Проверяем и извлекаем копию…", "Checking and extracting copy…")
                    try await self.prepareRecovery?()
                    try task.run()
                } catch {
                    button.isEnabled = true
                    status.stringValue = error is CancellationError ? self.label("Восстановление отменено.","Recovery cancelled.") : error.localizedDescription
                }
            }
        }
    }

    private func read(_ args: [String], completion: @escaping (Data) throws -> Void) {
        refresh.isEnabled = false
        export.isEnabled = false
        let command = Process(), pipe = Pipe()
        command.executableURL = core
        command.arguments = [state.appendingPathComponent("library.sqlite3").path] + args
        command.standardOutput = pipe
        DispatchQueue.global(qos: .userInitiated).async {
            let result = Result<Data, Error> {
                try command.run()
                let data = pipe.fileHandleForReading.readDataToEndOfFile()
                command.waitUntilExit()
                guard command.terminationStatus == 0 else { throw CocoaError(.fileReadUnknown) }
                return data
            }
            DispatchQueue.main.async {
                defer {
                    self.refresh.isEnabled = true
                    self.export.isEnabled = self.screens.indexOfSelectedItem >= 0
                }
                do { try completion(result.get()) }
                catch { self.status.stringValue = self.label("Не удалось получить или сохранить данные. Обновите список и проверьте доступ.", "Could not read or save data. Refresh the list and check access.") }
            }
        }
    }

    @objc private func load() {
        documents.removeAll()
        boards.removeAllItems()
        selectBoard()
        guard FileManager.default.fileExists(atPath: state.appendingPathComponent("library.sqlite3").path) else {
            status.stringValue = label("На этом Mac пока нет библиотеки.", "No local library yet.")
            return
        }
        status.stringValue = label("Читаем список документов…", "Reading documents…")
        read(["list"]) { [self] data in
            let lines = data.split(separator: 10)
            let decoded = lines.compactMap { try? JSONDecoder().decode(Document.self, from: Data($0)) }
            documents = decoded.filter { !$0.screens.isEmpty }
            for doc in documents { boards.menu?.addItem(withTitle: doc.title, action: nil, keyEquivalent: "") }
            if !documents.isEmpty { boards.selectItem(at: 0) }
            selectBoard()
            if decoded.count != lines.count {
                status.stringValue = label("Некоторые документы не удалось прочитать.", "Some documents could not be read.")
                return
            }
            status.stringValue = documents.isEmpty
                ? label("Нет личных экранов.", "No personal screens.")
                : label("Сохраняется исходный HTML без дополнительных файлов, истории и обсуждений.", "Saves the original HTML without external assets, history or discussions.")
        }
    }

    @objc private func selectBoard() {
        screens.removeAllItems()
        boards.isEnabled = !documents.isEmpty
        if documents.indices.contains(boards.indexOfSelectedItem) {
            for screen in documents[boards.indexOfSelectedItem].screens {
                screens.menu?.addItem(withTitle: screen.title, action: nil, keyEquivalent: "")
            }
            screens.selectItem(at: 0)
        }
        screens.isEnabled = screens.numberOfItems > 0
        export.isEnabled = screens.isEnabled && refresh.isEnabled
    }

    @objc private func save() {
        guard let window, documents.indices.contains(boards.indexOfSelectedItem) else { return }
        let doc = documents[boards.indexOfSelectedItem]
        guard doc.screens.indices.contains(screens.indexOfSelectedItem) else { return }
        let screen = doc.screens[screens.indexOfSelectedItem]
        let panel = NSSavePanel()
        panel.allowedContentTypes = [.html]
        panel.nameFieldStringValue = "Atlas.html"
        panel.beginSheetModal(for: window) { [self] answer in
            guard answer == .OK, let url = panel.url else { return }
            let id = screen.id ?? ""
            let selector = id.isEmpty ? "legacy-screen" : "screen"
            read([selector, doc.id, String(doc.revision), id.isEmpty ? String(screen.index) : id]) { [self] data in
                try data.write(to: url, options: .atomic)
                status.stringValue = label("Сохранено в ", "Saved to ") + url.lastPathComponent
            }
        }
    }
}
