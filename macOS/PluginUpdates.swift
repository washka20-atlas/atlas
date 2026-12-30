import Foundation
import WebKit

struct PluginCode: Decodable {
  let js, css: String
  var last: String? = nil
  static let page = """
    <!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy"
    content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
    <style>:root{color-scheme:light dark}body{margin:0}</style><div id="panel"></div>
    """
  @MainActor func configuration() -> WKWebViewConfiguration {
    let config = WKWebViewConfiguration()
    config.websiteDataStore = .nonPersistent()
    config.userContentController.addUserScript(
      WKUserScript(
        source: js, injectionTime: .atDocumentEnd, forMainFrameOnly: true, in: .defaultClient))
    return config
  }
}

// Exercise the signed candidate without a bridge or live documents before switching the registry.
@MainActor
final class PluginTrial: NSObject, WKNavigationDelegate {
  private var completion: CheckedContinuation<Void, Error>?
  private var view: WKWebView?
  private var panel = ""
  private var command = ""
  private func finish(_ ok: Bool) {
    guard let done = completion else { return }
    completion = nil
    view?.stopLoading()
    view = nil
    if ok {
      done.resume()
    } else {
      done.resume(
        throwing: PluginFailure(message: "Проверка панели не прошла. Сохранена текущая версия."))
    }
  }
  func check(_ code: PluginCode, manifest: PluginInfo.Manifest) async throws {
    if manifest.panel == "service" {
      guard code.js.isEmpty, code.css.isEmpty, manifest.commands.isEmpty else {
        throw PluginFailure(message: "Пакет службы не должен содержать исполняемый код.")
      }
      return
    }
    panel = manifest.panel
    command = manifest.commands.first?.id ?? ""
    let v = WKWebView(
      frame: NSRect(x: 0, y: 0, width: 280, height: 400), configuration: code.configuration())
    view = v
    v.navigationDelegate = self
    try await withCheckedThrowingContinuation { (done: CheckedContinuation<Void, Error>) in
      completion = done
      v.loadHTMLString(PluginCode.page, baseURL: nil)
      DispatchQueue.main.asyncAfter(deadline: .now() + 6) { [weak self] in self?.finish(false) }
    }
  }
  func webView(
    _ view: WKWebView, decidePolicyFor action: WKNavigationAction,
    decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
  ) {
    decisionHandler(action.request.url?.absoluteString == "about:blank" ? .allow : .cancel)
  }
  func webView(_ view: WKWebView, didFinish navigation: WKNavigation!) {
    view.callAsyncJavaScript(
      """
      const get=window.atlasReceive;
      if(!get || !window.atlasDispose) return false;
      const row={id:'probe',title:'Atlas',revision:1};
      if(panel==='document'){
        if(get({type:'documents.changed',documents:[row],selected:row.id})!==true)return false;
      }else if(panel==='canvas'){
        if(get({type:'canvas.changed',zoom:1,ids:['a'],id:'a',page:'probe',language:'ru'})!==true)return false;
        if(!document.getElementById('fit'))return false;
      }else if(panel==='library'){
        if(get({type:'library.changed',language:'ru',pins:[],resume:null,recent:[],pages:[],trash:false,filter:'all'})!==true)return false;
      }else{
        get({type:'selection.changed',selection:{document:'probe',screen:'a',title:'Atlas',revision:1}});
        if(command && get({type:'command',command,request:'test'})?.type!=='result')return false;
      }
      await Promise.resolve();
      const rendered=!!document.querySelector('#panel')?.childElementCount;
      window.atlasDispose();
      return rendered;
      """, arguments: ["panel": panel, "command": command], in: nil, in: .defaultClient
    ) { [weak self] result in
      self?.finish((try? result.get() as? Bool) == true)
    }
  }
}

struct PluginDownloads {
  let state: URL
  var configuration = URLSessionConfiguration.ephemeral
  private var directory: URL { state.appendingPathComponent("PluginDownloads", isDirectory: true) }
  private func fetch(_ name: String, limit: Int) async throws {
    let root = URL(string: "https://github.com/washka20-atlas/atlas/releases/download/plugins-v1/")!
    let request = URLRequest(
      url: root.appendingPathComponent(name), cachePolicy: .reloadIgnoringLocalCacheData,
      timeoutInterval: 20)
    let session = URLSession(configuration: configuration)
    defer { session.invalidateAndCancel() }
    let (bytes, response) = try await session.bytes(for: request)
    guard let http = response as? HTTPURLResponse, http.statusCode == 200,
      http.url?.scheme == "https", http.expectedContentLength <= Int64(limit)
    else { throw URLError(.badServerResponse) }
    var data = Data()
    for try await byte in bytes {
      guard data.count < limit else { throw URLError(.dataLengthExceedsMaximum) }
      data.append(byte)
    }
    let fm = FileManager.default
    try fm.createDirectory(
      at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    guard try directory.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink != true else {
      throw CocoaError(.fileWriteNoPermission)
    }
    try data.write(to: directory.appendingPathComponent(name), options: .atomic)
  }
  func refresh(_ host: PluginHost) async throws -> [String] {
    try await fetch("index.json", limit: 1_048_576)
    try await fetch("index.json.sig", limit: 64)
    return try await JSONDecoder().decode([String].self, from: host.run("refreshIndex"))
  }
  func stage(_ offer: PluginCatalog.Offer, host: PluginHost) async throws {
    let r = offer.release
    let name = r.sha256 + ".atlasplugin"
    try await fetch(name, limit: r.size)
    try await fetch(name + ".sig", limit: 64)
    let data = try await host.run("checkPackage", ["hash": r.sha256])
    let code = try JSONDecoder().decode(PluginCode.self, from: data)
    try await PluginTrial().check(code, manifest: r.manifest)
  }
}
