import AppKit
import WebKit

private final class FixtureFeed: URLProtocol {
  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func stopLoading() {}
  override func startLoading() {
    let url = request.url!
    precondition(url.deletingLastPathComponent().absoluteString=="https://github.com/washka20-atlas/atlas/releases/download/plugins-v1/")
    precondition(request.value(forHTTPHeaderField:"Authorization") == nil)
    let path=URL(fileURLWithPath:CommandLine.arguments[1]).appendingPathComponent("Release").appendingPathComponent(url.lastPathComponent)
    guard let data=try? Data(contentsOf:path) else {
      client?.urlProtocol(self,didFailWithError:URLError(.networkConnectionLost))
      return
    }
    let response=HTTPURLResponse(url:url,statusCode:200,httpVersion:"HTTP/1.1",headerFields:["Content-Length":String(data.count)])!
    client?.urlProtocol(self,didReceive:response,cacheStoragePolicy:.notAllowed)
    client?.urlProtocol(self,didLoad:data)
    client?.urlProtocolDidFinishLoading(self)
  }
}

@main @MainActor
struct ArtifactSmoke {
  static func wait(_ message: String, _ predicate: () -> Bool) {
    let end = Date().addingTimeInterval(12)
    while !predicate() {
      if Date() > end { fatalError(message) }
      RunLoop.current.run(until: Date().addingTimeInterval(0.03))
    }
  }
  static func query(_ view: WKWebView, _ code: String) -> String {
    var answer: String?
    view.evaluateJavaScript(code) { value, error in
      answer = value as? String ?? error?.localizedDescription ?? "nil"
    }
    wait("no JS answer") { answer != nil }
    return answer!
  }
  static func run(_ body: @escaping () async throws -> Void) {
    var finished = false
    Task {
      do {
        try await body()
        finished = true
      } catch { fatalError(error.localizedDescription) }
    }
    wait("asynchronous action") { finished }
  }
  static func main() throws {
    NSApplication.shared.setActivationPolicy(.accessory)
    NSApp.finishLaunching()
    let root = URL(fileURLWithPath: CommandLine.arguments[1])
    let bin = URL(fileURLWithPath: CommandLine.arguments[2])
    let host = PluginHost(binaries: bin, state: root)
    let manager = PluginManager(binaries: bin, state: root, label: { ru, _ in ru })
    var board: String?
    manager.openBoard = { board = $0 }
    manager.openArtifacts("old")
    wait("no standalone document") { manager.artifacts?.currentDocument?.id == "old" }
    let reader = manager.artifacts!
    wait("no document view") {
      reader.viewer?.isLoading == false && reader.sidebar?.isLoading == false
    }
    wait("no Vue list") { query(reader.sidebar!, "document.body.innerText").contains("Исходник") }
    precondition(query(reader.viewer!, "document.body.innerText").contains("2024"))
    reader.copyToCanvas()
    precondition(board == nil)
    reader.importFile(root.appendingPathComponent("Example"))
    wait("no imported HTML") {
      reader.currentDocument?.title == "Example" && reader.viewer?.isLoading == false
    }
    let doc = reader.currentDocument!
    wait("script, styles or isolation failed") {
      query(
        reader.viewer!,
        "[document.body.dataset.loaded,getComputedStyle(document.body).color,!!window.webkit?.messageHandlers?.artifacts,!!window.webkit?.messageHandlers?.atlasUpdates].join('|')"
      ) == "yes|rgb(12, 34, 56)|false|false"
    }
    let saved = reader.viewer!
    _ = query(saved, "document.querySelector('input').value='abc'")
    reader.load(doc.id)
    wait("form changed") { query(saved, "document.querySelector('input').value") == "abc" }
    manager.show(from:reader.window)
    func artifactSwitch(_ view:NSView)->NSSwitch? {
      if let s=view as? NSSwitch, s.identifier?.rawValue=="atlas.artifacts" { return s }
      return view.subviews.compactMap(artifactSwitch).first
    }
    func change(_ on:Bool) {
      wait("manager busy") { !manager.busy }
      let control=artifactSwitch(manager.window!.contentView!)!
      control.state=on ? .on : .off
      precondition(NSApp.sendAction(control.action!,to:control.target,from:control))
      wait("artifacts not switched") { !manager.busy && reader.paused != on }
    }
    let bounds=reader.window!.frame
    for _ in 0..<3 {
      _ = query(reader.sidebar!, "const q=document.querySelector('input[type=search]');q.value='Ex';q.dispatchEvent(new Event('input',{bubbles:true}));'done'")
      change(false)
      precondition(reader.viewer===saved && reader.currentDocument?.id==doc.id && reader.sidebar==nil)
      change(true)
      wait("sidebar search was lost"){query(reader.sidebar!,"document.querySelector('input[type=search]')?.value")=="Ex"}
      precondition(reader.window!.frame == bounds && reader.viewer===saved && query(saved,"document.querySelector('input').value")=="abc")
    }
    print("PASS live HTML input, sidebar search and artifact window survived 3 switches")
    _ = query(reader.sidebar!, "const clear=document.querySelector('input[type=search]');clear.value='';clear.dispatchEvent(new Event('input',{bubbles:true}));'done'")
    wait("not all artifacts visible"){query(reader.sidebar!,"String(document.querySelectorAll('nav button').length)")=="2"}
    manager.close()
    try doc.export(to: root.appendingPathComponent("Export"))
    _ = query(
      reader.sidebar!, "document.querySelector('nav button:not([aria-current=true])').click()")
    wait("Vue cannot open old document") { reader.currentDocument?.id == "old" }
    reader.load(doc.id)
    wait("cannot return to new document") { reader.currentDocument?.id == doc.id }
    manager.libraryChanged(true)
    reader.copyToCanvas()
    if FileManager.default.fileExists(atPath:bin.deletingLastPathComponent().appendingPathComponent("Resources/atlas.canvas.atlasplugin").path) {
      wait("no canvas copy") { board != nil }
      precondition(board != doc.id)
    } else {
      precondition(!reader.canvas && board == nil)
    }
    reader.close()
    precondition(reader.viewer == nil && reader.sidebar == nil && manager.artifacts == nil)
    run {
      _ = try await host.run("disable", ["id": "atlas.artifacts"])
      let cat = try await host.catalog()
      let plugin = cat.plugins.first { $0.manifest.id == "atlas.artifacts" }!
      precondition(!plugin.enabled)
      _ = try await host.run(
        "enable", ["ids": [plugin.manifest.id], "approved": [plugin.manifest.id: plugin.hash]])
    }
    manager.openArtifacts()
    wait("did not resume") { manager.artifacts?.currentDocument?.id == doc.id }
    manager.artifacts?.close()
    print(
      "PASS offline Vue list, legacy HTML, relative CSS and JS, no bridge, import/export, separate copy, resume"
    )
    if CommandLine.arguments.contains("--update") {
      var previousVersion:String?
      run {
        previousVersion=try await host.catalog().plugins.first { $0.manifest.id == "atlas.artifacts" }?.manifest.version
        precondition(previousVersion != nil)
        let config=URLSessionConfiguration.ephemeral
        config.protocolClasses=[FixtureFeed.self]
        let downloads=PluginDownloads(state:root,configuration:config)
        _=try await downloads.refresh(host)
        let signature=root.appendingPathComponent("Release/index.json.sig")
        try FileManager.default.moveItem(at:signature,to:root.appendingPathComponent("saved.sig"))
        do {_=try await downloads.refresh(host);fatalError("partial index accepted")}catch{}
        let feed = try await host.catalog().feed!
        let offer = feed.releases.first { $0.release.manifest.id == "atlas.artifacts" }!
        precondition(offer.compatible && offer.installed)
        let hash = offer.release.sha256
        try await downloads.stage(offer,host:host)
        let code = try await JSONDecoder().decode(
          PluginCode.self, from: host.run("checkPackage", ["hash": hash]))
        try await PluginTrial().check(code, manifest: offer.release.manifest)
        let broken = PluginCode(js: "window.atlasReceive=()=>false", css: "")
        do {
          try await PluginTrial().check(broken, manifest: offer.release.manifest)
          fatalError("broken panel accepted")
        } catch {}
        _ = try await host.run("update", ["approved": ["atlas.artifacts": hash]])
      }
      manager.openArtifacts()
      wait("updated instance") { manager.artifacts?.currentDocument?.id == doc.id }
      wait("new code not loaded") {
        query(manager.artifacts!.sidebar!, "document.body.dataset.release") == "updated"
      }
      manager.artifacts?.close()
      run {
        _ = try await host.run("rollback", ["id": "atlas.artifacts"])
        let p = try await host.catalog().plugins.first { $0.manifest.id == "atlas.artifacts" }
        precondition(p?.manifest.version == previousVersion && p?.enabled == true)
      }
      print(
        "PASS real signed package, offline trial, rejected broken script, reload without a rebuild, rollback"
      )
    }
  }
}
