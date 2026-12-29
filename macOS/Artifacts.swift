import AppKit
import UniformTypeIdentifiers
import WebKit

struct ArtifactRecord: Codable {
  let id, title: String
  let revision: Int64
  var fields: [String: Any] { ["id": id, "revision": revision] }
}

struct ArtifactDocument: Decodable {
  let id, entry, title: String
  let revision: Int64
  let files: [String: String]
  static let textTypes = ["html", "htm", "js", "mjs", "css", "json", "txt"]
  static func mime(_ name: String) -> String {
    let ext = (name as NSString).pathExtension.lowercased()
    return [
      "js": "text/javascript", "mjs": "text/javascript", "css": "text/css", "html": "text/html",
      "htm": "text/html",
    ][ext]
      ?? UTType(filenameExtension: ext)?.preferredMIMEType ?? "application/octet-stream"
  }
  static func read(_ url: URL) throws -> [String: Any] {
    let fm = FileManager.default
    let keys: Set<URLResourceKey> = [
      .isDirectoryKey, .isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey,
    ]
    let folder = try url.resourceValues(forKeys: keys).isDirectory == true
    let base = folder ? url : url.deletingLastPathComponent()
    var files: [String: String] = [:]
    var remaining = 32 * 1024 * 1024
    func add(_ file: URL) throws {
      let info = try file.resourceValues(forKeys: keys)
      guard info.isSymbolicLink != true else { throw CocoaError(.fileReadNoPermission) }
      if info.isDirectory == true { return }
      let ext = file.pathExtension.lowercased()
      let text = textTypes.contains(ext)
      guard
        text
          || [
            "jpg", "jpeg", "png", "gif", "svg", "ico", "webp", "avif", "woff", "woff2", "ttf",
            "otf",
          ].contains(ext)
      else { return }
      guard info.isRegularFile == true, files.count < 256, (info.fileSize ?? Int.max) <= remaining,
        file.resolvingSymlinksInPath().path.hasPrefix(base.resolvingSymlinksInPath().path + "/")
      else {
        throw PluginFailure(message: "Проверьте пути и размер. Допустимо до 256 файлов и 32 МиБ.")
      }
      let data = try Data(contentsOf: file)
      remaining -= data.count
      let key = file.pathComponents.dropFirst(base.pathComponents.count).joined(separator: "/")
      if text {
        guard let value = String(data: data, encoding: .utf8) else {
          throw CocoaError(.fileReadInapplicableStringEncoding)
        }
        files[key] = value
      } else {
        files[key] = "data:" + mime(key) + ";base64," + data.base64EncodedString()
      }
    }
    if folder {
      var failure: Error?
      guard
        let walker = fm.enumerator(
          at: url, includingPropertiesForKeys: Array(keys),
          options: [.skipsHiddenFiles, .skipsPackageDescendants],
          errorHandler: { _, e in
            failure = e
            return false
          })
      else { throw CocoaError(.fileReadNoPermission) }
      for case let file as URL in walker { try add(file) }
      if let failure { throw failure }
    } else {
      try add(url)
    }
    let pages = files.keys.filter {
      ["htm", "html"].contains(($0 as NSString).pathExtension.lowercased())
    }
    guard
      let entry = pages.first(where: { $0.lowercased() == "index.html" })
        ?? (pages.count == 1 ? pages.first : nil)
    else { throw PluginFailure(message: "Выберите один HTML или папку с index.html и ресурсами.") }
    return [
      "title": folder ? url.lastPathComponent : url.deletingPathExtension().lastPathComponent,
      "entry": entry, "files": files, "operation_id": UUID().uuidString,
    ]
  }

  func bytes(_ key: String) throws -> Data {
    guard let value = files[key] else { throw CocoaError(.fileNoSuchFile) }
    if !Self.textTypes.contains((key as NSString).pathExtension.lowercased()),
      value.hasPrefix("data:"), let comma = value.range(of: ";base64,")
    {
      guard let data = Data(base64Encoded: String(value[comma.upperBound...])) else {
        throw CocoaError(.fileReadCorruptFile)
      }
      return data
    }
    return Data(value.utf8)
  }

  func export(to destination: URL) throws {
    if files.count == 1 {
      try bytes(entry).write(to: destination, options: .atomic)
      return
    }
    let fm = FileManager.default
    let stage = destination.deletingLastPathComponent().appendingPathComponent(
      ".atlas-" + UUID().uuidString)
    try fm.createDirectory(
      at: stage, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
    defer { try? fm.removeItem(at: stage) }
    for path in files.keys {
      let parts = path.components(separatedBy: "/")
      guard
        parts.allSatisfy({
          !$0.isEmpty && !$0.hasPrefix(".") && !$0.contains(":") && !$0.contains("\\")
        })
      else { throw CocoaError(.fileWriteInvalidFileName) }
      let target = parts.reduce(stage) { $0.appendingPathComponent($1) }
      try fm.createDirectory(
        at: target.deletingLastPathComponent(), withIntermediateDirectories: true)
      try bytes(path).write(to: target, options: .withoutOverwriting)
    }
    try fm.moveItem(at: stage, to: destination)
  }
}

// This view owns exactly one document. It has no user scripts, handlers or filesystem access.
final class ArtifactResources: NSObject, WKURLSchemeHandler {
  let document: ArtifactDocument
  init(_ document: ArtifactDocument) { self.document = document }
  func webView(_ view: WKWebView, stop task: WKURLSchemeTask) {}
  func webView(_ view: WKWebView, start task: WKURLSchemeTask) {
    do {
      guard let url = task.request.url, url.host == "local", url.scheme == "atlas-resource" else {
        throw URLError(.badURL)
      }
      let name = String(url.path.dropFirst())
      let type = ArtifactDocument.mime(name)
      var data = try document.bytes(name)
      if type == "text/html" {
        let policy = """
          <meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src atlas-resource: 'unsafe-inline'; style-src atlas-resource: 'unsafe-inline'; img-src atlas-resource: data: blob:; font-src atlas-resource: data:; connect-src atlas-resource:; form-action 'none'; base-uri 'none'; frame-src 'none'">
          """
        data.insert(contentsOf: policy.utf8, at: 0)
      }
      task.didReceive(
        URLResponse(
          url: url, mimeType: type, expectedContentLength: data.count, textEncodingName: nil))
      task.didReceive(data)
      task.didFinish()
    } catch { task.didFailWithError(error) }
  }
}

@MainActor
final class ArtifactWindow: NSWindowController, NSWindowDelegate, WKScriptMessageHandler,
  WKNavigationDelegate
{
  private let host: PluginHost
  private let side = NSView()
  private let content = NSView()
  private let placeholder = NSTextField(labelWithString: "Выберите документ слева или импортируйте HTML")
  private let status = NSTextField(labelWithString: "")
  private let save = NSButton(title: "Экспорт…", target: nil, action: nil)
  private let copyButton = NSButton(title: "Создать копию на холсте", target: nil, action: nil)
  private var docs: [ArtifactRecord] = []
  private var token = UUID()
  private var ready = false
  private var css = ""
  private var disposed = false
  private(set) var paused = false
  private(set) var writing = false
  private let pausedView = NSStackView()
  private var bar: NSStackView!
  private var sidebarState: [String:Any]?
  private var pendingID: String?
  private weak var focus: NSResponder?
  var manage: (() -> Void)?
  private(set) var sidebar: WKWebView?
  private(set) var viewer: WKWebView?
  private(set) var currentDocument: ArtifactDocument?
  var onCopy: ((String) -> Void)?
  var onClose: (() -> Void)?
  var canvas = false { didSet { copyButton.isHidden = !canvas } }

  init(host: PluginHost) {
    self.host = host
    let win = NSWindow(
      contentRect: NSRect(x: 0, y: 0, width: 1050, height: 670),
      styleMask: [.titled, .closable, .resizable, .miniaturizable], backing: .buffered, defer: false
    )
    super.init(window: win)
    win.delegate = self
    win.isReleasedWhenClosed = false
    win.minSize = NSSize(width: 780, height: 420)
    win.title = "Артефакты"
    win.center()
    let root = win.contentView!
    let reload = NSButton(title: "Обновить список", target: self, action: #selector(refresh))
    save.target = self
    save.action = #selector(exportHTML)
    save.isEnabled = false
    copyButton.target = self
    copyButton.action = #selector(copyToCanvas)
    copyButton.isHidden = true
    copyButton.isEnabled = false
    status.lineBreakMode = .byTruncatingMiddle
    status.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    bar = NSStackView(views: [reload, status, NSView(), copyButton, save])
    placeholder.textColor = .secondaryLabelColor
    placeholder.translatesAutoresizingMaskIntoConstraints = false
    content.addSubview(placeholder)
    bar.spacing = 10
    pausedView.orientation = .vertical
    pausedView.spacing = 12
    let heading=NSTextField(labelWithString:"Плагин «Артефакты» выключен")
    heading.font = .systemFont(ofSize:18, weight:.semibold)
    pausedView.addArrangedSubview(heading)
    pausedView.addArrangedSubview(NSTextField(labelWithString:"Включите его, чтобы вернуться к открытому документу."))
    pausedView.addArrangedSubview(NSButton(title:"Открыть плагины",target:self,action:#selector(showPlugins)))
    pausedView.isHidden = true
    for view in [side, bar!, content, pausedView] {
      view.translatesAutoresizingMaskIntoConstraints = false
      root.addSubview(view)
    }
    NSLayoutConstraint.activate([
      placeholder.centerXAnchor.constraint(equalTo:content.centerXAnchor),
      placeholder.centerYAnchor.constraint(equalTo:content.centerYAnchor),
      pausedView.centerXAnchor.constraint(equalTo:root.centerXAnchor),
      pausedView.centerYAnchor.constraint(equalTo:root.centerYAnchor),
      side.leadingAnchor.constraint(equalTo: root.leadingAnchor),
      side.topAnchor.constraint(equalTo: root.topAnchor),
      side.bottomAnchor.constraint(equalTo: root.bottomAnchor),
      side.widthAnchor.constraint(equalToConstant: 275),
      bar.leadingAnchor.constraint(equalTo: side.trailingAnchor, constant: 12),
      bar.trailingAnchor.constraint(equalTo: root.trailingAnchor, constant: -12),
      bar.topAnchor.constraint(equalTo: root.topAnchor, constant: 10),
      content.leadingAnchor.constraint(equalTo: side.trailingAnchor),
      content.trailingAnchor.constraint(equalTo: root.trailingAnchor),
      content.topAnchor.constraint(equalTo: bar.bottomAnchor, constant: 10),
      content.bottomAnchor.constraint(equalTo: root.bottomAnchor),
    ])
  }
  required init?(coder: NSCoder) { fatalError() }
  private func note(_ text: String) {
    status.stringValue = text
    status.toolTip = text
  }
  func start(_ data: Data, id: String? = nil) throws {
    let plugin = try JSONDecoder().decode(PluginCode.self, from: data)
    mountSidebar(plugin)
    showWindow(nil)
    load(id ?? plugin.last)
  }
  @objc private func showPlugins() { manage?() }

  func pause() async {
    guard !disposed, !paused else { return }
    paused = true
    token = UUID()
    focus = window?.firstResponder
    ready = false
    side.isHidden = true
    content.isHidden = true
    bar.isHidden = true
    pausedView.isHidden = false
    if let view=sidebar {
      view.configuration.userContentController.removeScriptMessageHandler(forName:"artifacts",contentWorld:.defaultClient)
      sidebarState = try? await view.callAsyncJavaScript("""
        const search=document.querySelector('input[type=search]');
        const saved={text:search?.value||'',top:document.querySelector('nav')?.scrollTop||0};
        window.atlasDispose?.();
        return saved;
      """,arguments:[:],in:nil,contentWorld:.defaultClient) as? [String:Any]
      view.stopLoading()
      view.removeFromSuperview()
      sidebar = nil
    }
  }
  func resume(_ data: Data) throws {
    guard paused, !disposed else { return }
    let plugin=try JSONDecoder().decode(PluginCode.self,from:data)
    mountSidebar(plugin)
    paused = false
    pausedView.isHidden = true
    side.isHidden = false
    content.isHidden = false
    bar.isHidden = false
    if let id=pendingID { load(id) }
    else if docs.isEmpty && currentDocument == nil { load(plugin.last) }
    if let focus { window?.makeFirstResponder(focus) }
    focus=nil
  }

  private func mountSidebar(_ plugin: PluginCode) {
    css = plugin.css
    let config = plugin.configuration()
    config.userContentController.add(self, contentWorld: .defaultClient, name: "artifacts")
    let view = WKWebView(frame: side.bounds, configuration: config)
    view.autoresizingMask = [.width, .height]
    sidebar = view
    view.navigationDelegate = self
    side.addSubview(view)
    view.loadHTMLString(PluginCode.page, baseURL: nil)
  }
  func webView(
    _ view: WKWebView, decidePolicyFor action: WKNavigationAction,
    decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
  ) {
    let url = action.request.url
    let local = view === viewer && url?.scheme == "atlas-resource" && url?.host == "local"
    let initial = view === sidebar && !ready && url?.absoluteString == "about:blank"
    decisionHandler(
      !disposed && !paused && action.targetFrame?.isMainFrame == true && (initial || local) ? .allow : .cancel)
  }
  func webView(_ view: WKWebView, didFinish navigation: WKNavigation!) {
    if view === sidebar && !paused {
      ready = true
      publish()
    }
  }
  private func publish() {
    guard !paused, ready, let view = sidebar, let data = try? JSONEncoder().encode(docs),
      let list = try? JSONSerialization.jsonObject(with: data)
    else { return }
    let event: [String: Any] = [
      "type": "documents.changed", "documents": list,
      "selected": currentDocument?.id as Any? ?? NSNull(),
    ]
    view.callAsyncJavaScript(
      """
      if (!document.getElementById('panelCSS')) {
          const style=document.createElement('style');style.id='panelCSS';style.textContent=css;document.head.append(style)
      }
      const ok=window.atlasReceive(payload);
      if(ok && saved){
        await Promise.resolve();
        const search=document.querySelector('input[type=search]');
        if(search){
          search.value=saved.text;
          search.dispatchEvent(new Event('input',{bubbles:true}));
          await Promise.resolve();
          const nav=document.querySelector('nav');
          if(nav)nav.scrollTop=saved.top;
        }
      }
      return ok;
      """, arguments: ["css": css, "payload": event, "saved":sidebarState as Any? ?? NSNull()], in: nil, in: .defaultClient
    ) { [weak self,weak view] result in
      guard let self, self.sidebar === view, !self.paused else { return }
      if (try? result.get() as? Bool) != true {
        self.note("Панель не ответила. Проверьте версию плагина.")
      }
    }
    sidebarState=nil
  }
  @objc private func refresh() { load(currentDocument?.id) }
  func load(_ id: String?) {
    guard !disposed, !paused else { return }
    pendingID=id
    let current = UUID()
    token = current
    Task {
      do {
        let data = try await host.run("list", artifacts: true)
        guard !disposed, current == token else { return }
        docs = try JSONDecoder().decode([ArtifactRecord].self, from: data)
        if let row = docs.first(where: { $0.id == id }) {
          open(row)
        } else {
          pendingID=nil
          clear()
          note(id == nil ? "Выберите или импортируйте HTML" : "Документ недоступен")
          publish()
        }
      } catch { if !disposed && token == current { note(error.localizedDescription) } }
    }
  }
  private func clear() {
    viewer?.stopLoading()
    viewer?.removeFromSuperview()
    viewer = nil
    placeholder.isHidden=false
    currentDocument = nil
    save.isEnabled = false
    copyButton.isEnabled = false
  }
  private func open(_ item: ArtifactRecord) {
    guard !paused, !disposed else { return }
    pendingID=item.id
    let current = UUID()
    token = current
    if let doc = currentDocument, doc.id == item.id, doc.revision == item.revision {
      pendingID=nil
      publish()
      return
    }
    Task {
      do {
        let data = try await host.run("open", item.fields, artifacts: true)
        guard current == token, !disposed else { return }
        let doc = try JSONDecoder().decode(ArtifactDocument.self, from: data)
        clear()
        placeholder.isHidden=true
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.setURLSchemeHandler(ArtifactResources(doc), forURLScheme: "atlas-resource")
        let view = WKWebView(frame: content.bounds, configuration: config)
        view.navigationDelegate = self
        view.autoresizingMask = [.width, .height]
        content.addSubview(view)
        viewer = view
        currentDocument = doc
        pendingID=nil
        let url = URL(string: "atlas-resource://local/")!.appendingPathComponent(doc.entry)
        view.load(URLRequest(url: url))
        save.isEnabled = true
        copyButton.isEnabled = true
        window?.title = doc.title + " — Артефакты"
        note(doc.entry)
        publish()
        _ = try await host.run("rememberArtifact", ["document": doc.id])
      } catch { if !disposed && token == current { note(error.localizedDescription) } }
    }
  }
  func userContentController(
    _ controller: WKUserContentController, didReceive message: WKScriptMessage
  ) {
    guard !disposed, !paused, ready, message.webView === sidebar, message.frameInfo.isMainFrame,
      let info = message.body as? [String: Any], let action = info["action"] as? String
    else { return }
    if action == "import", info.count == 1 {
      importHTML()
      return
    }
    guard action == "open", info.count == 3, let id = info["id"] as? String,
      let rev = info["revision"] as? Int64,
      let row = docs.first(where: { $0.id == id && $0.revision == rev })
    else { return }
    open(row)
  }
  @objc func importHTML() {
    guard !paused, !disposed, !writing else { return }
    let dialog = NSOpenPanel()
    dialog.canChooseDirectories = true
    dialog.allowedContentTypes = [.html, .folder]
    dialog.message =
      "Выберите HTML или папку с index.html. Все поддерживаемые ресурсы выбранной папки попадут в документ."
    if dialog.runModal() == .OK, let url = dialog.url { importFile(url) }
  }
  func importFile(_ url: URL) {
    guard !paused, !disposed, !writing else { return }
    writing=true
    Task {
      defer { writing=false }
      do {
        let fields = try await Task.detached { try ArtifactDocument.read(url) }.value
        guard !disposed, !paused else { return }
        let result = try await host.run("import", fields, artifacts: true)
        guard !disposed else { return }
        load(try JSONDecoder().decode(ArtifactRecord.self, from: result).id)
      } catch { note(error.localizedDescription) }
    }
  }
  @objc private func exportHTML() {
    guard !paused, !disposed, let doc = currentDocument else { return }
    let panel = NSSavePanel()
    panel.nameFieldStringValue =
      doc.files.count == 1 ? (doc.entry as NSString).lastPathComponent : "Артефакт"
    if doc.files.count > 1 { panel.message = "Будет создана новая папка с HTML и ресурсами." }
    guard panel.runModal() == .OK, let url = panel.url else { return }
    Task {
      do {
        try await Task.detached { try doc.export(to: url) }.value
        note("Сохранено")
      } catch { note(error.localizedDescription) }
    }
  }
  @objc func copyToCanvas() {
    guard !disposed, !paused, !writing, canvas, let doc = currentDocument, copyButton.isEnabled else { return }
    writing=true
    copyButton.isEnabled = false
    Task {
      defer { copyButton.isEnabled = currentDocument != nil; writing=false }
      do {
        let data = try await host.run(
          "copy", ["id": doc.id, "revision": doc.revision, "operation_id": UUID().uuidString],
          artifacts: true)
        if !disposed && !paused && canvas {
          onCopy?(try JSONDecoder().decode(ArtifactRecord.self, from: data).id)
        }
      } catch { note(error.localizedDescription) }
    }
  }
  func windowWillClose(_ notification: Notification) {
    disposed = true
    clear()
    sidebar?.configuration.userContentController.removeScriptMessageHandler(
      forName: "artifacts", contentWorld: .defaultClient)
    sidebar?.callAsyncJavaScript(
      "window.atlasDispose?.()", arguments: [:], in: nil, in: .defaultClient, completionHandler: nil
    )
    sidebar?.stopLoading()
    sidebar?.removeFromSuperview()
    sidebar = nil
    onClose?()
  }
}
