import Foundation
import WebKit

// The SDK host runs in its own content world. Only the test profile accepts external host code.
@MainActor
final class PluginBridge {
    private let host: PluginHost
    private let runtime: WKWebView
    private let receiver = Receiver()
    private typealias Grants = [String: [String]]
    private struct Registration: Equatable {
        let hash: String
        let grants: Grants
    }
    private struct Active: Decodable {
        let id, sha256: String
        let descriptor: PluginActions
    }
    private let sandbox: Bool
    private var registered: [String: Registration] = [:]
    private var owners: [String: String] = [:]
    private var sessions: [String: WKWebView] = [:]
    private static let channel = "atlasSDK"
    private static let maxEnvelope = 64 * 1024 + 256
    let target: PluginTarget

    private static func read(_ file: URL, limit: Int) throws -> Data {
        let info = try file.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey])
        guard info.isRegularFile == true, info.isSymbolicLink != true, let size = info.fileSize, size <= limit else {
            throw PluginFailure(message: "Неверный файл SDK: \(file.lastPathComponent)")
        }
        return try Data(contentsOf: file)
    }

    private static func local(_ catalog: PluginCatalog) -> [String: Registration] {
        var result: [String: Registration] = [:]
        for plugin in catalog.plugins where plugin.installed && plugin.manifest.panel == "selection" {
            let id = plugin.manifest.id
            guard plugin.manifest.permissions == ["selection.read"], !id.hasPrefix("atlas."),
                  let descriptor = catalog.locals?[id]?.descriptor, descriptor.sha256 == plugin.hash,
                  let grants = descriptor.grants, !grants.isEmpty else { continue }
            result[id] = Registration(hash: plugin.hash, grants: grants)
        }
        return result
    }

    static func make(host: PluginHost, catalog: PluginCatalog, state: URL,
                     target: PluginTarget, sdkHost: URL? = nil) async throws -> PluginBridge? {
        let source: URL
        var entries: [String: Registration] = [:]
        if catalog.sandbox {
            guard let path = ProcessInfo.processInfo.environment["ATLAS_PLUGIN_SDK"] else { return nil }
            let directory = URL(fileURLWithPath: path, isDirectory: true).resolvingSymlinksInPath()
            let profile = state.resolvingSymlinksInPath().path
            guard path.hasPrefix("/"), directory.path != profile, !directory.path.hasPrefix(profile + "/") else {
                throw PluginFailure(message: "Каталог SDK должен находиться вне тестового профиля.")
            }
            let data = try read(directory.appendingPathComponent("grants.json"), limit: 256 * 1024)
            let grants = try JSONDecoder().decode([String: Grants].self, from: data)
            for p in catalog.plugins where p.manifest.panel == "selection" && p.manifest.permissions == ["selection.read"] {
                if let rights = grants[p.manifest.id] { entries[p.manifest.id] = Registration(hash: p.hash, grants: rights) }
            }
            source = directory.appendingPathComponent("host.js")
        } else {
            entries = local(catalog)
            guard !entries.isEmpty else { return nil }
            guard let url = sdkHost ?? Bundle.main.url(forResource: "AtlasPluginHost", withExtension: "js"), url.isFileURL else {
                throw PluginFailure(message: "Не найден проверенный хост SDK.")
            }
            source = url
        }
        guard !entries.isEmpty else { return nil }
        let bridge = PluginBridge(host: host, target: target, sandbox: catalog.sandbox)
        let script = String(decoding: try read(source, limit: 2 * 1024 * 1024), as: UTF8.self)
        _ = try await bridge.runtime.callAsyncJavaScript(script + "\n" + hostAdapter,
            arguments: ["sandbox": catalog.sandbox], contentWorld: .defaultClient)
        _ = try await bridge.replace(entries, catalog: catalog)
        return bridge
    }

    func matches(_ catalog: PluginCatalog) -> Bool {
        sandbox == catalog.sandbox && (sandbox || registered == Self.local(catalog))
    }

    func refresh(_ catalog: PluginCatalog) async throws -> Set<String> {
        guard !sandbox && !catalog.sandbox else { throw PluginFailure(message: "Изменился профиль SDK.") }
        return try await replace(Self.local(catalog), catalog: catalog)
    }

    private func replace(_ entries: [String: Registration], catalog: PluginCatalog) async throws -> Set<String> {
        let changed = Set(entries.keys).union(registered.keys).filter { registered[$0] != entries[$0] }
        for (token, view) in sessions where owners[token].map(changed.contains) == true { disconnect(view) }
        let manifests = catalog.plugins.map(\.manifest).filter { changed.contains($0.id) && entries[$0.id] != nil }
        let descriptions = String(decoding: try JSONEncoder().encode(manifests), as: UTF8.self)
        _ = try await runtime.callAsyncJavaScript("window.replacePlugins(ids, JSON.parse(descriptions), rights)",
            arguments: ["ids": Array(changed), "descriptions": descriptions, "rights": entries.mapValues(\.grants)],
            contentWorld: .defaultClient)
        registered = entries
        return changed
    }

    private init(host: PluginHost, target: PluginTarget, sandbox: Bool) {
        self.host = host
        self.target = target
        self.sandbox = sandbox
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        runtime = WKWebView(frame: .zero, configuration: config)
        receiver.bridge = self
        install(in: runtime)
    }

    private func install(in view: WKWebView) {
        view.configuration.userContentController.addScriptMessageHandler(receiver, contentWorld: .defaultClient,
                                                                          name: Self.channel)
    }

    private func authorize(_ token: String, _ view: WKWebView) async throws {
        guard let id = owners[token], let entry = registered[id] else { throw CancellationError() }
        if !sandbox {
            let active = try await JSONDecoder().decode([Active].self, from: host.run("extensions"))
            guard active.contains(where: {
                $0.id == id && $0.sha256 == entry.hash && $0.descriptor.grants == entry.grants
            }) else { throw CancellationError() }
        }
        _ = try await host.run("inspect", target.fields)
        guard sessions[token] === view, view.superview != nil else { throw CancellationError() }
    }

    func connect(_ view: WKWebView, id: String, hash: String? = nil) async throws {
        guard let entry = registered[id] else { return }
        guard sandbox || hash == entry.hash else { throw CancellationError() }
        let token = UUID().uuidString
        sessions[token] = view
        owners[token] = id
        do {
            try await authorize(token, view)
            _ = try await runtime.callAsyncJavaScript("await window.connect(id, token)",
                arguments: ["id": id, "token": token], contentWorld: .defaultClient)
            guard sessions[token] === view else { return }
            install(in: view)
            _ = try await view.callAsyncJavaScript(Self.panelAdapter, arguments: ["id": id], contentWorld: .defaultClient)
        } catch {
            disconnect(view)
            throw error
        }
    }

    func disconnect(_ view: WKWebView) {
        guard let token = sessions.first(where: { $0.value === view })?.key else { return }
        sessions.removeValue(forKey: token)
        owners.removeValue(forKey: token)
        view.configuration.userContentController.removeScriptMessageHandler(forName: Self.channel,
                                                                            contentWorld: .defaultClient)
        runtime.callAsyncJavaScript("window.disconnect(token)", arguments: ["token": token],
                                    in: nil, in: .defaultClient, completionHandler: nil)
        view.callAsyncJavaScript("window.atlasAbort?.()", arguments: [:], in: nil,
                                 in: .defaultClient, completionHandler: nil)
    }

    private final class Receiver: NSObject, WKScriptMessageHandlerWithReply {
        weak var bridge: PluginBridge?

        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                                   replyHandler: @escaping (Any?, String?) -> Void) {
            guard let bridge, let source = message.webView, message.frameInfo.isMainFrame,
                  message.frameInfo.webView === source, source.configuration.userContentController === controller,
                  message.world == .defaultClient, message.name == PluginBridge.channel else {
                replyHandler(nil, "denied")
                return
            }
            Task { @MainActor in
                do { replyHandler(try await bridge.route(from: source, body: message.body), nil) }
                catch { replyHandler(nil, "unavailable") }
            }
        }
    }

    private func route(from source: WKWebView, body: Any) async throws -> String {
        let token: String, raw: String, panel: WKWebView
        let toPanel = source === runtime
        if toPanel {
            guard let envelope = body as? [String: String], let key = envelope["token"],
                  let request = envelope["raw"], let view = sessions[key] else { throw CancellationError() }
            (token, raw, panel) = (key, request, view)
        } else {
            guard let key = sessions.first(where: { $0.value === source })?.key, let request = body as? String else {
                throw CancellationError()
            }
            (token, raw, panel) = (key, request, source)
        }
        let invalid = #"{"ok":false,"code":"invalid"}"#
        guard raw.utf8.count <= Self.maxEnvelope else { return invalid }
        try await authorize(token, panel)
        let destination = toPanel ? panel : runtime
        let script = toPanel ? "return window.atlasDeliver(raw)" : "return window.dispatch(token, raw)"
        let result = try await destination.callAsyncJavaScript(script, arguments: ["token": token, "raw": raw],
                                                               contentWorld: .defaultClient)
        try await authorize(token, panel)
        guard let response = result as? String, response.utf8.count <= Self.maxEnvelope else { return invalid }
        return response
    }
}

private extension PluginBridge {
    static let hostAdapter = """
        const host = AtlasHost.createPluginHost([], sandbox ? 'sandbox' : 'production')
        const sessions = new Map(), pending = new Map()
        window.replacePlugins = (ids, manifests, rights) => {
          for (const id of ids) host.remove(id)
          for (const manifest of manifests) {
            const {id} = manifest
            // Rust checks the dependency graph before each delivery. Only explicit peers use this host.
            host.add({description:{...manifest,dependencies:[]}, verified:!sandbox, grants:new Set(['selection.read'])})
            host.register(id, rights[id], ctx => {
              const token = pending.get(id)
              if (!token) throw Error('unavailable')
              sessions.set(token, {id, ctx, subscriptions:new Map()})
              ctx.signal.addEventListener('abort', () => sessions.delete(token), {once:true})
            })
          }
        }
        window.connect = async (id, token) => {
          pending.set(id, token)
          try { await host.enable(id) }
          finally { pending.delete(id) }
        }
        window.disconnect = token => {
          const entry = sessions.get(token)
          if (entry) host.disable(entry.id)
        }
        let sequence = 0
        window.dispatch = async (token, raw) => {
          const entry = sessions.get(token)
          const failure = code => JSON.stringify({ok:false, code})
          if (!entry) return failure('unavailable')
          const {ctx, subscriptions} = entry
          const deliver = async args => {
            const text = await webkit.messageHandlers.atlasSDK.postMessage({token, raw:JSON.stringify(args)})
            const result = JSON.parse(text)
            if (!result.ok) throw Error('failed')
            return result.value
          }
          try {
            const args = JSON.parse(raw)
            if (!Array.isArray(args) || args.length !== 3) return failure('invalid')
            const [op,name,payload] = args
            let value = null
            if (op === 'has') value = ctx.has(name)
            else if (op === 'invoke') value = await ctx.invoke(name,payload)
            else if (op === 'emit') ctx.emit(name,payload)
            else if (op === 'off') {
              subscriptions.get(name)?.()
              subscriptions.delete(name)
            } else if (op === 'handle' || op === 'on') {
              if (!Number.isSafeInteger(payload) || subscriptions.has(payload)) return failure('invalid')
              const remove = op === 'on'
                ? ctx.on(name, data => deliver(['on',payload,data]))
                : ctx.handle(name, async (data,signal) => {
                    const number = ++sequence
                    const cancel = () => deliver(['cancel',number,null]).catch(error => {
                      if (!ctx.signal.aborted) console.warn(error)
                    })
                    signal.addEventListener('abort', cancel, {once:true})
                    try { return await deliver(['handle',payload,data,number]) }
                    finally { signal.removeEventListener('abort', cancel) }
                  })
              subscriptions.set(payload,remove)
            } else return failure('denied')
            return JSON.stringify({ok:true,value})
          } catch (error) { return failure(error.code || 'invalid') }
        }
        """

    static let panelAdapter = """
        const lifecycle = new AbortController(), handlers = new Map(), requests = new Map()
        const fail = code => Object.assign(Error(code),{code})
        const send = async (op,name,payload=null) => {
          if (lifecycle.signal.aborted) throw fail('unavailable')
          let raw
          try { raw = JSON.stringify([op,name,payload]) }
          catch { throw fail('invalid') }
          let result
          try { result = JSON.parse(await webkit.messageHandlers.atlasSDK.postMessage(raw)) }
          catch { throw fail('unavailable') }
          if (!result.ok) throw fail(result.code)
          return result.value
        }
        let sequence = 0
        const subscribe = async (op,name,callback) => {
          if (typeof callback !== 'function') throw fail('invalid')
          const key = ++sequence
          handlers.set(key,callback)
          try { await send(op,name,key) }
          catch (error) { handlers.delete(key); throw error }
          return async () => { if (handlers.delete(key)) await send('off',key) }
        }
        window.atlasAbort = () => {
          lifecycle.abort()
          for (const request of requests.values()) request.abort()
          requests.clear()
          handlers.clear()
        }
        window.atlasDeliver = async raw => {
          const [op,key,payload,number] = JSON.parse(raw)
          try {
            let value = null
            if (op === 'cancel') requests.get(key)?.abort()
            else if (op === 'on') await handlers.get(key)?.(payload)
            else {
              const request = new AbortController()
              requests.set(number,request)
              try {
                const cancelled = new Promise((_,reject) =>
                  request.signal.addEventListener('abort', () => reject(fail('unavailable')), {once:true}))
                value = await Promise.race([handlers.get(key)(payload,request.signal),cancelled])
              }
              finally { requests.delete(number) }
            }
            return JSON.stringify({ok:true,value})
          } catch { return JSON.stringify({ok:false,code:'failed'}) }
        }
        await window.atlasActivate?.(Object.freeze({
          id, signal:lifecycle.signal,
          has:async name => !lifecycle.signal.aborted && await send('has',name),
          invoke:(name,payload) => send('invoke',name,payload),
          emit:(name,payload) => send('emit',name,payload),
          handle:(name,fn) => subscribe('handle',name,fn),
          on:(name,fn) => subscribe('on',name,fn)
        }))
        """
}
