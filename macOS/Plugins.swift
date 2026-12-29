import AppKit
import WebKit

struct PluginRuntime: Decodable, Equatable {
    let services, handlers: [String:Bool]
    var fields: [String:[String:Bool]] { ["services":services,"handlers":handlers] }
}

struct PluginInfo: Decodable {
    struct Manifest: Decodable {
        struct Command: Decodable {
            let id: String
            let title: String
        }
        let id, name, version, panel: String
        let dependencies, permissions: [String]
        let commands: [Command]
    }
    let manifest: Manifest
    let size: Int64
    let hash: String
    let enabled, installed: Bool
    var hasData: Bool
}

struct PluginCatalog: Decodable {
    struct Offer: Decodable {
        struct Release: Decodable {
            let manifest: PluginInfo.Manifest
            let sha256, minApp, channel: String
            let size: Int
        }
        let release: Release
        let compatible, installed: Bool
    }
    struct Feed: Decodable {
        let checked: Double
        let beta, expired, invalid, configured: Bool
        let releases: [Offer]
        let rollback: [String]
    }
    var feed: Feed? = nil
    var plugins: [PluginInfo]
    let errors: [String]
    let sandbox: Bool
    let retained: [String]
}

struct PluginTarget: Equatable {
    let document, screen: String
    let revision: Int64

    init?(_ fields: [String: Any]) {
        guard let board = fields["document"] as? String, !board.isEmpty,
              let id = fields["screen"] as? String, !id.isEmpty,
              let rev = fields["revision"] as? NSNumber, rev.int64Value > 0 else { return nil }
        document = board
        screen = id
        revision = rev.int64Value
    }

    var fields: [String: Any] { ["document": document, "screen": screen, "revision": revision] }
}

struct PluginLink {
    let id, command: String
    let target: PluginTarget

    init?(_ url: URL) {
        guard url.scheme == "atlas", url.host == "plugin", url.path.isEmpty, url.query == nil,
              url.port == nil, url.user == nil, url.password == nil, url.absoluteString.utf8.count <= 4096,
              let raw = URLComponents(url: url, resolvingAgainstBaseURL: false)?.percentEncodedFragment,
              let pairs = URLComponents(string: "?" + raw)?.queryItems else { return nil }
        var values: [String: String] = [:]
        for pair in pairs {
            guard values[pair.name] == nil, let value = pair.value, !value.isEmpty else { return nil }
            values[pair.name] = value
        }
        guard values.count == 5, let id = values["id"], let command = values["command"],
              let rev = Int64(values["revision"] ?? ""),
              let target = PluginTarget(["document": values["document"] ?? "",
                                         "screen": values["screen"] ?? "", "revision": rev]) else { return nil }
        self.id = id
        self.command = command
        self.target = target
    }
}

struct PluginFailure: LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

// Only native controls can invoke the registry. Never forward a WebKit message as a core action.
final class PluginHost {
    private let core, database: URL
    private let queue = DispatchQueue(label: "local.atlas.plugin-manager", qos: .userInitiated)

    init(binaries: URL, state: URL) {
        core = binaries.appendingPathComponent("atlas-core")
        database = state.appendingPathComponent("library.sqlite3")
    }

    func run(_ action: String, _ fields: [String: Any] = [:], artifacts: Bool = false) async throws -> Data {
        let input = try JSONSerialization.data(withJSONObject: fields.merging(["action": action]) { _, op in op })
        return try await withCheckedThrowingContinuation { continuation in
            queue.async { [core, database] in
                continuation.resume(with: Result {
                    let child = Process(), request = Pipe(), output = Pipe(), errors = Pipe()
                    child.executableURL = core
                    child.arguments = [database.path, artifacts ? "artifacts" : "plugins"]
                    child.standardInput = request
                    child.standardOutput = output
                    child.standardError = errors
                    guard input.count <= (artifacts ? 64*1024*1024 : 65536) else { throw PluginFailure(message: "Слишком большой запрос") }
                    try child.run()
                    do {
                        try request.fileHandleForWriting.write(contentsOf: input)
                        try request.fileHandleForWriting.close()
                    } catch {
                        child.terminate()
                        throw error
                    }
                    let data = output.fileHandleForReading.readDataToEndOfFile()
                    child.waitUntilExit()
                    guard child.terminationStatus == 0 else {
                        let text = String(decoding: errors.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
                        throw PluginFailure(message: String(text.prefix(400)).trimmingCharacters(in: .whitespacesAndNewlines))
                    }
                    return data
                })
            }
        }
    }

    func catalog() async throws -> PluginCatalog {
        try await JSONDecoder().decode(PluginCatalog.self, from: run("catalog"))
    }
}

@MainActor
final class PluginPanel: NSWindowController, WKNavigationDelegate, NSWindowDelegate {
    private let host: PluginHost
    private var web: WKWebView?
    private var generation = UUID()
    private var initial = true
    private var prepared: [String: Any]?
    private var request: [String: Any] = [:]
    private var selection: (id:String, command:String, target:PluginTarget)?
    var pluginID: String? { selection?.id }
    private let status = NSTextField(wrappingLabelWithString: "")
    private(set) var applied: PluginTarget?
    private(set) var failure: String?
    var onClose: (() -> Void)?
    var onApplied: (() -> Void)?

    init(host: PluginHost) {
        self.host = host
        let win = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 430, height: 296),
                           styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
        win.isReleasedWhenClosed = false
        win.minSize = NSSize(width: 340, height: 240)
        win.center()
        super.init(window: win)
        win.delegate = self
        status.textColor = .secondaryLabelColor
        status.frame = NSRect(x: 20, y: 16, width: 390, height: 52)
        status.autoresizingMask = [.width]
        win.contentView?.addSubview(status)
    }

    required init?(coder: NSCoder) { fatalError() }

    func updateAvailability(_ plugin: PluginInfo?) {
        guard let selection else { return }
        if let plugin {
            if web == nil && request.isEmpty && failure == nil {
                present(plugin, command:selection.command, target:selection.target, focus:false)
            }
        } else {
            dispose()
            status.stringValue = "Плагин выключен. Выделение сохранено в этом окне."
        }
    }

    func present(_ plugin: PluginInfo, command: String, target: PluginTarget, focus:Bool = true) {
        dispose()
        selection = (plugin.manifest.id, command, target)
        window?.title = plugin.manifest.name
        status.stringValue = "Проверка доступа…"
        if focus { showWindow(nil) }
        let token = generation
        request = target.fields.merging(["id": plugin.manifest.id, "command": command,
                                         "request": token.uuidString]) { _, value in value }
        Task {
            do {
                let data = try await host.run("prepare", request)
                guard token == generation else { return }
                guard let payload = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                      let js = payload["js"] as? String else { throw PluginFailure(message: "Нет кода панели") }
                prepared = payload
                let config = WKWebViewConfiguration()
                config.websiteDataStore = .nonPersistent()
                config.userContentController.addUserScript(WKUserScript(source: js, injectionTime: .atDocumentEnd,
                    forMainFrameOnly: true, in: .defaultClient))
                let view = WKWebView(frame: .zero, configuration: config)
                web = view
                initial = true
                view.navigationDelegate = self
                guard let box = window?.contentView else { return }
                view.frame = NSRect(x: 0, y: 72, width: box.bounds.width, height: box.bounds.height-72)
                view.autoresizingMask = [.width,.height]
                box.addSubview(view)
                view.loadHTMLString("""
                <!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy"
                content="default-src 'none'; style-src 'unsafe-inline'; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'">
                <style>:root{color-scheme:light dark}body{margin:20px;overflow-wrap:anywhere}</style><div id="panel"></div>
                """, baseURL: nil)
            } catch { if token == generation { fail(error) } }
        }
    }

    func webView(_ view: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let allow = initial && view === web && action.targetFrame?.isMainFrame == true &&
            action.request.url?.absoluteString == "about:blank"
        initial = false
        decisionHandler(allow ? .allow : .cancel)
    }

    func webView(_ view: WKWebView, didFinish navigation: WKNavigation!) {
        guard view === web, let payload = prepared else { return }
        prepared = nil
        let token = generation
        let args = payload.filter { $0.key != "js" }
        view.callAsyncJavaScript("""
            const style=document.createElement('style');style.textContent=css;document.head.append(style);
            window.atlasReceive(event);
            return window.atlasReceive(command);
            """, arguments: args, in: nil, in: .defaultClient) { [weak self] result in
            guard let self, self.generation == token else { return }
            Task { @MainActor in
                guard self.generation == token else { return }
                do {
                    var fields = self.request
                    fields["reply"] = try result.get()
                    let data = try await self.host.run("complete", fields)
                    guard self.generation == token else { return }
                    guard let reply = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                          reply["type"] as? String == "result" else {
                        throw PluginFailure(message: "Команда плагина отклонена")
                    }
                    self.applied = PluginTarget(fields)
                    self.status.stringValue = "Только чтение выделения · Ревизия \(self.applied?.revision ?? 0)"
                    self.onApplied?()
                } catch { if self.generation == token { self.fail(error) } }
            }
        }
    }

    func webViewWebContentProcessDidTerminate(_ view: WKWebView) {
        if view === web { fail(PluginFailure(message: "Панель остановлена. Откройте её снова.")) }
    }

    private func fail(_ error: Error) {
        dispose()
        failure = error.localizedDescription
        status.stringValue = error.localizedDescription
    }

    func dispose() {
        generation = UUID()
        prepared = nil
        applied = nil
        failure = nil
        request.removeAll()
        web?.callAsyncJavaScript("window.atlasDispose?.()", arguments: [:], in: nil, in: .defaultClient, completionHandler: nil)
        web?.stopLoading()
        web?.removeFromSuperview()
        web = nil
    }

    func windowWillClose(_ notification: Notification) {
        selection = nil
        dispose()
        onClose?()
    }
}
