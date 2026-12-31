import AppKit
import UniformTypeIdentifiers
import WebKit

struct PluginActions: Decodable, Equatable {
  struct Entry: Decodable, Equatable {
    let command, result: String
    let permissions, places: [String]
    let background: Bool
  }
  let actions: [Entry]
  let editor: [String:String]?
  let grants: [String:[String]]?
  let sha256: String

  func matchesPermissions(_ other:Self) -> Bool {
    actions==other.actions && editor==other.editor && grants==other.grants
  }

  var grantedNames:[String] {
    (grants ?? [:]).flatMap { kind,names in names.map { kind+" · "+$0 } }.sorted()
  }
}

struct LocalPlugin: Decodable {
  let manifest: PluginInfo.Manifest
  let descriptor: PluginActions?
  let sha256, js, css: String
  let approval: String?

  var permissions: [String] {
    var values = Set(descriptor?.actions.flatMap(\.permissions) ?? manifest.permissions)
    if descriptor?.actions.contains(where: \.background) == true { values.insert("MCP · чтение выделения") }
    return values.sorted() + (descriptor?.grantedNames ?? [])
  }

  static func source(_ chosen: URL) throws -> URL {
    let flags = try chosen.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey])
    guard flags.isSymbolicLink != true else { throw PluginFailure(message: "Выберите исходную папку или пакет.") }
    guard flags.isDirectory == true else { return chosen }
    let fm = FileManager.default
    for folder in [chosen, chosen.appendingPathComponent("dist", isDirectory: true)] {
      if !fm.fileExists(atPath: folder.path) { continue }
      guard try folder.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink != true else {
        throw PluginFailure(message: "Выберите исходную папку сборки.")
      }
      let files = try fm.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)
        .filter { $0.pathExtension == "atlasplugin" }
      if files.count == 1 { return files[0] }
      if files.count > 1 { throw PluginFailure(message: "В папке несколько плагинов. Выберите один пакет.") }
    }
    throw PluginFailure(message: "Не найден .atlasplugin. Соберите плагин и выберите пакет или папку dist.")
  }

  @MainActor static func choose(for window: NSWindow) async throws -> URL? {
    let panel = NSOpenPanel()
    panel.canChooseDirectories = true
    panel.canChooseFiles = true
    panel.allowsMultipleSelection = false
    panel.resolvesAliases = false
    panel.message = "Выберите .atlasplugin или папку со сборкой"
    guard await panel.beginSheetModal(for: window) == .OK, let url = panel.url else { return nil }
    return url
  }
}

extension PluginHost {
  func localPreview(_ source: URL) async throws -> LocalPlugin {
    try await JSONDecoder().decode(LocalPlugin.self, from: run("localPreview", ["path":source.path]))
  }
  func currentExtension(_ id: String, _ hash: String) async throws -> LocalPlugin {
    try await JSONDecoder().decode(LocalPlugin.self, from: run("extension", ["id":id,"sha256":hash]))
  }
}

// This view has no Atlas message handlers, persistent storage, file URL or network access.
@MainActor
final class LocalPluginView: NSObject, WKNavigationDelegate {
  private let view: WKWebView
  private let candidate: LocalPlugin
  private var initial = true
  private var ready: CheckedContinuation<Void,Error>?
  private var outstanding: CheckedContinuation<Any,Error>?
  private var generation = UUID()
  private var original = Data()
  private var destination: URL?
  private var writeElement: ((String) async throws -> Void)?
  private var editorContainer: NSView?
  private let status = NSTextField(labelWithString: "")
  private var validate: (() async throws -> Void)?
  private(set) var saving = false
  var closed: (() -> Void)?

  init(_ candidate: LocalPlugin) {
    self.candidate = candidate
    let code = PluginCode(js:candidate.js, css:candidate.css)
    view = WKWebView(frame:NSRect(x:0,y:0,width:720,height:460),configuration:code.configuration())
    super.init()
    view.navigationDelegate = self
  }

  func load() async throws {
    try await withCheckedThrowingContinuation { (done: CheckedContinuation<Void,Error>) in
      ready = done
      view.loadHTMLString(PluginCode.page,baseURL:nil)
      DispatchQueue.main.asyncAfter(deadline:.now()+6) { [weak self] in
        if self?.ready != nil { self?.failed() }
      }
    }
    _ = try await call("""
      const style=document.createElement('style'); style.textContent=css; document.head.append(style);
      if (kinds.some(kind=>kind!=='text') && typeof window.atlasDispose!=='function') throw Error('dispose');
      for (const kind of kinds) {
        if (kind==='document' && (typeof window.atlasOpen!=='function'||typeof window.atlasSave!=='function')) throw Error('editor');
        if (kind==='text' && typeof window.atlasExecute!=='function') throw Error('command');
        if (kind==='selection' && typeof window.atlasReceive!=='function') throw Error('panel');
      }
      """, ["css":candidate.css,"kinds":candidate.descriptor?.actions.map(\.result) ?? ["selection"]])
  }

  private func failed() {
    let error = PluginFailure(message:"Плагин не отвечает. Изменения не применены.")
    ready?.resume(throwing:error)
    ready = nil
    outstanding?.resume(throwing:error)
    outstanding = nil
    view.stopLoading()
    status.stringValue = error.message
  }

  private func call(_ script:String, _ args:[String:Any] = [:]) async throws -> Any {
    guard outstanding == nil else { throw PluginFailure(message:"Дождитесь завершения операции.") }
    generation = UUID()
    let token = generation
    return try await withCheckedThrowingContinuation { done in
      outstanding = done
      view.callAsyncJavaScript(script, arguments:args, in:nil, in:.defaultClient) { [weak self] result in
        guard let self, self.generation == token, let continuation = self.outstanding else { return }
        self.outstanding = nil
        continuation.resume(with:result)
      }
      DispatchQueue.main.asyncAfter(deadline:.now()+6) { [weak self] in
        if self?.generation == token && self?.outstanding != nil { self?.failed() }
      }
    }
  }

  func probe() async throws {
    try await load()
    let sample: [String:Any] = ["document":"sample","screen":"first","title":"Проверка","revision":1]
    if let descriptor = candidate.descriptor {
      for action in descriptor.actions {
        if action.result == "text" { _ = try await execute(action.command,sample) }
        if action.result == "document" {
          _ = try await call("window.atlasOpen({name, text:'Atlas', revision:1}); await Promise.resolve();",
                            ["name":"sample."+(descriptor.editor?["extension"] ?? "txt")])
          guard try await call("return typeof window.atlasSave()==='string'") as? Bool == true else {
            throw PluginFailure(message:"Редактор не возвращает текст.")
          }
        }
      }
    }
    if candidate.descriptor == nil || candidate.descriptor?.actions.contains(where:{$0.result == "selection"}) == true {
      let cmds = candidate.descriptor?.actions.filter{$0.result=="selection"}.map(\.command)
        ?? candidate.manifest.commands.map(\.id)
      let validated = try await call("""
        await window.atlasReceive({type:'selection.changed',selection});
        for(const command of commands){
          const result=await window.atlasReceive({type:'command',command,request:'trial'});
          if(result?.type!=='result'||result.request!=='trial'||!result.selection||
            Object.keys(result.selection).length!==4||
            Object.keys(selection).some(key=>result.selection[key]!==selection[key]))return false;
        }
        return true;
        """, ["selection":sample,"commands":cmds]) as? Bool
      guard validated==true else {throw PluginFailure(message:"Панель не прошла проверку команды.")}
    }
    _ = try await call("await window.atlasDispose?.()")
  }

  func execute(_ command:String,_ selection:[String:Any]) async throws -> String {
    let result = try await call("""
      const result=await window.atlasExecute(command,selection);
      if(typeof result!=='string'||result.length>65536)throw Error('output');return result;
      """,["command":command,"selection":selection])
    guard let text = result as? String, text.utf8.count <= 65536 else {
      throw PluginFailure(message:"Некорректный результат команды.")
    }
    return text
  }

  func webView(_ webView:WKWebView, decidePolicyFor action:WKNavigationAction,
               decisionHandler:@escaping(WKNavigationActionPolicy)->Void) {
    let allow = initial && action.targetFrame?.isMainFrame == true && action.request.url?.absoluteString == "about:blank"
    initial = false
    decisionHandler(allow ? .allow : .cancel)
  }
  func webView(_ webView:WKWebView,didFinish navigation:WKNavigation!) {
    ready?.resume()
    ready = nil
  }
  func webViewWebContentProcessDidTerminate(_ webView:WKWebView) { failed() }

  private static func readText(_ url: URL) throws -> Data {
    let info = try url.resourceValues(forKeys:[.isSymbolicLinkKey,.isRegularFileKey,.fileSizeKey])
    let limit = 8 * 1024 * 1024
    guard info.isSymbolicLink != true, info.isRegularFile == true, let size=info.fileSize, size<=limit else {
      throw PluginFailure(message:"Выберите обычный текстовый файл до 8 МиБ.")
    }
    let handle = try FileHandle(forReadingFrom:url)
    defer { try? handle.close() }
    let data = try handle.read(upToCount:limit+1) ?? Data()
    guard data.count <= limit else { throw PluginFailure(message:"Слишком большой файл.") }
    return data
  }

  func edit(_ file:URL, in window:NSWindow, validate:@escaping () async throws -> Void) async throws {
    original = try Self.readText(file)
    guard let text=String(data:original,encoding:.utf8) else { throw PluginFailure(message:"Файл должен быть в UTF-8.") }
    destination=file
    try await open(name:file.lastPathComponent,text:text,revision:1,in:window,validate:validate)
  }

  func open(name:String,text:String,revision:Int64,in window:NSWindow,
            validate:@escaping () async throws -> Void,write:((String) async throws -> Void)?=nil) async throws {
    let filename=(name as NSString).lastPathComponent
    guard let container=window.contentView,
          (filename as NSString).pathExtension.lowercased()==candidate.descriptor?.editor?["extension"],
          text.utf8.count<=8*1024*1024,filename.utf8.count<=512,revision>0 else {
      throw PluginFailure(message:"Откройте текстовый файл поддерживаемого формата до 8 МиБ.")
    }
    try await load()
    try await validate()
    _ = try await call("window.atlasOpen({name,text,revision})",["name":filename,"text":text,"revision":revision])
    try await validate()
    writeElement=write
    self.validate = validate
    let root = NSView(frame:container.bounds)
    root.autoresizingMask = [.width,.height]
    root.wantsLayer = true
    root.layer?.backgroundColor = NSColor.windowBackgroundColor.cgColor
    status.stringValue = filename
    status.lineBreakMode = .byTruncatingMiddle
    status.setContentCompressionResistancePriority(.defaultLow,for:.horizontal)
    let save = NSButton(title:"Сохранить и закрыть",target:self,action:#selector(saveClick))
    let cancel = NSButton(title:"Закрыть без сохранения",target:self,action:#selector(closeEditor))
    let bar = NSStackView(views:[status,cancel,save])
    for child in [bar as NSView,view] {
      child.translatesAutoresizingMaskIntoConstraints = false
      root.addSubview(child)
    }
    NSLayoutConstraint.activate([
      bar.leadingAnchor.constraint(equalTo:root.leadingAnchor,constant:16),bar.trailingAnchor.constraint(equalTo:root.trailingAnchor,constant:-16),
      bar.topAnchor.constraint(equalTo:root.topAnchor,constant:10),view.topAnchor.constraint(equalTo:bar.bottomAnchor,constant:10),
      view.leadingAnchor.constraint(equalTo:root.leadingAnchor),view.trailingAnchor.constraint(equalTo:root.trailingAnchor),
      view.bottomAnchor.constraint(equalTo:root.bottomAnchor)])
    editorContainer = root
    container.addSubview(root)
    window.makeFirstResponder(view)
  }

  func save() async throws {
    guard !saving,let validate else { throw PluginFailure(message:"Редактор занят.") }
    saving = true
    defer { saving = false }
    let value = try await call("const t=window.atlasSave(); if(typeof t!=='string'||t.length>8388608) throw Error('text');return t")
    guard let string = value as? String, string.utf8.count <= 8 * 1024 * 1024 else { throw PluginFailure(message:"Некорректный текст.") }
    try await validate()
    if let writeElement {
      try await writeElement(string)
      status.stringValue="Сохранено на холсте"
      return
    }
    guard let file=destination else {throw PluginFailure(message:"Документ уже закрыт.")}
    let next = Data(string.utf8)
    var error: NSError?
    var result: Result<Void,Error>?
    NSFileCoordinator().coordinate(writingItemAt:file,options:.forReplacing,error:&error) { url in
      result = Result {
        guard try Self.readText(url) == self.original else {
          throw PluginFailure(message:"Файл изменился снаружи. Ваша версия осталась в редакторе.")
        }
        try next.write(to:url,options:.atomic)
      }
    }
    if let error { throw error }
    guard let result else { throw PluginFailure(message:"Файл не сохранён.") }
    try result.get()
    original = next
    status.stringValue = "Сохранено · " + file.lastPathComponent
  }

  @objc private func saveClick() {
    Task { do { try await save(); closeEditor() } catch { status.stringValue = error.localizedDescription } }
  }

  var ownerWindow: NSWindow? { editorContainer?.window }
  func requestDecision() {
    status.stringValue = saving ? "Идёт сохранение…" : "Сохранить изменения перед закрытием?"
    ownerWindow?.makeKeyAndOrderFront(nil)
    ownerWindow?.makeFirstResponder(view)
  }

  @objc func closeEditor() {
    guard !saving else { return }
    view.callAsyncJavaScript("window.atlasDispose?.()",arguments:[:],in:nil,in:.defaultClient,completionHandler:nil)
    editorContainer?.removeFromSuperview()
    editorContainer = nil
    writeElement=nil
    validate=nil
    view.stopLoading()
    closed?()
  }
}

// A folder selection opts in for this session. A stored path alone never starts a watcher.
@MainActor
final class LocalFolderWatch {
  let source:URL
  private let update:()->Void
  private var events=[DispatchSourceFileSystemObject]()
  private var debounce:DispatchWorkItem?

  init(source:URL,update:@escaping ()->Void) {
    self.source=source
    self.update=update
    observe()
  }

  private func observe() {
    events.forEach{$0.cancel()}
    events.removeAll()
    let folder=source.deletingLastPathComponent()
    let locations=[source,source.deletingPathExtension().appendingPathExtension("mcp.json"),folder,folder.deletingLastPathComponent()]
    for url in locations {
      let fd=open(url.path,O_EVTONLY | O_NOFOLLOW)
      guard fd>=0 else { continue }
      let event=DispatchSource.makeFileSystemObjectSource(fileDescriptor:fd,eventMask:[.write,.rename,.delete],queue:.main)
      event.setCancelHandler{Darwin.close(fd)}
      event.setEventHandler{[weak self] in self?.schedule()}
      events.append(event)
      event.resume()
    }
  }

  func schedule() {
    debounce?.cancel()
    let work=DispatchWorkItem { [weak self] in
      guard let self else {return}
      self.observe()
      self.update()
    }
    debounce=work
    DispatchQueue.main.asyncAfter(deadline:.now()+0.4, execute:work)
  }

  deinit {
    debounce?.cancel()
    events.forEach{$0.cancel()}
  }
}
