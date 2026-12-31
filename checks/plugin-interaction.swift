import AppKit
import SQLite3
import WebKit

@main @MainActor
struct PluginInteraction {
    static let sandbox = ProcessInfo.processInfo.environment["ATLAS_TESTING"] == "1"
    static let providerID = sandbox ? "atlas.selection" : "dev.selection"

    static func wait(_ message: String, _ done: () -> Bool) {
        let deadline = Date().addingTimeInterval(12)
        while !done() {
            if Date() > deadline { fatalError(message) }
            RunLoop.current.run(until: Date().addingTimeInterval(0.02))
        }
    }

    static func check(_ view: WKWebView, _ script: String, world: WKContentWorld? = nil) {
        var complete = false
        view.callAsyncJavaScript(script.replacingOccurrences(of:"atlas.selection", with:providerID), arguments: [:], in: nil, in: world ?? .defaultClient) { result in
            do {
                let value = try result.get()
                precondition(value as? Bool == true, script)
            }
            catch { fatalError("\(script): \(error)") }
            complete = true
        }
        wait(script) { complete }
    }

    static func main() throws {
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        app.finishLaunching()
        let env = ProcessInfo.processInfo.environment
        print(sandbox ? "SDK test profile" : "SDK local profile")
        let state = URL(fileURLWithPath: env["ATLAS_STATE_DIR"]!, isDirectory: true)
        let binaries = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
        let manager = PluginManager(binaries: binaries, state: state, label: { ru, _ in ru })
        let target = PluginTarget(["document": "local", "screen": "a", "revision": 7])!
        manager.selectedScreen = { target }
        manager.show(from: nil)
        wait("Загрузка каталога") { !manager.busy }

        func views(_ node: NSView) -> [NSView] { [node] + node.subviews.flatMap(views) }
        func controls() -> [NSView] { views(manager.window!.contentView!) }
        func panel(_ id: String) -> PluginPanel? {
            app.windows.compactMap { $0.windowController as? PluginPanel }.first {
                $0.window?.isVisible == true && $0.pluginID == id
            }
        }
        func toggle(_ id: String, _ value: NSControl.StateValue) {
            let control = controls().compactMap { $0 as? NSSwitch }.first { $0.identifier?.rawValue == id }!
            control.state = value
            precondition(app.sendAction(control.action!, to: control.target, from: control))
            wait("Переключение \(id)") { !manager.busy }
        }
        func live(_ id: String) -> WKWebView {
            wait("Нет активной панели \(id)") {
                if let failure = panel(id)?.failure { fatalError(failure) }
                return panel(id)?.applied == target
            }
            let view = views(panel(id)!.window!.contentView!).compactMap { $0 as? WKWebView }.first!
            check(view, "while(!window.ready) await new Promise(r=>setTimeout(r,20)); return true")
            return view
        }
        func open(_ id: String) -> WKWebView {
            let item = controls().compactMap { $0 as? NSPopUpButton }.flatMap { $0.itemArray }.first {
                ($0.representedObject as? [String])?.first == id
            }!
            precondition(app.sendAction(item.action!, to: item.target, from: item))
            wait("Команда \(id)") { !manager.busy }
            return live(id)
        }

        var bookmarks = open("dev.bookmarks")
        let has = "await client.has('atlas.selection.inspect')"
        let read = "return (await client.invoke('atlas.selection.inspect',null)).title === 'Заказ'"
        check(bookmarks, "return client.id === 'dev.bookmarks' && !(\(has))")
        let selection = open(providerID)
        precondition(bookmarks !== selection && live("dev.bookmarks") === bookmarks)
        check(bookmarks, read)
        check(selection, "await client.emit('atlas.selection.changed',1); return true")
        check(bookmarks, """
            while(!events.length) await new Promise(r=>setTimeout(r,20))
            await window.unsubscribe()
            return events.join(',') === '1'
        """)
        check(selection, "await client.emit('atlas.selection.changed',2); return true")
        check(bookmarks, read)
        check(bookmarks, "return events.join(',') === '1'")
        print("PASS two SDK panels, request, event and unsubscribe")

        check(bookmarks, "return !window.webkit?.messageHandlers?.atlasSDK && !window.client", world: .page)
        check(bookmarks, """
            for (const action of [
              () => client.emit('atlas.selection.changed', 3),
              () => client.handle('atlas.selection.inspect', () => null),
              () => client.invoke('atlas.selection.inspect','я'.repeat(32768)),
              () => client.invoke('atlas.selection.inspect','large'),
              () => client.invoke('atlas.library.open', null)
            ]) {
              try { await action(); return false } catch (e) {
                if (!['invalid','denied','failed'].includes(e.code)) throw e
              }
            }
            const forged = {sender:'atlas.selection', id:'atlas.selection',
                            op:'emit', name:'atlas.selection.changed', payload:4}
            try {
              const reply = await webkit.messageHandlers.atlasSDK.postMessage(JSON.stringify(forged))
              return JSON.parse(reply).ok === false
            } catch { return true }
        """)
        check(bookmarks, read)
        print("PASS isolated world, forged sender, grants, request and response size")

        func suspend(_ provider: WKWebView) {
            check(provider, "window.finish = null; window.cancelled = false; return true")
            check(bookmarks, """
                window.pending = client.invoke('atlas.selection.inspect','wait')
                  .then(()=>'accepted', e=>e.code)
                return true
            """)
            check(provider, "while(!window.finish) await new Promise(r=>setTimeout(r,20)); return true")
        }
        suspend(selection)
        toggle(providerID, .off)
        precondition(selection.superview == nil && live("dev.bookmarks") === bookmarks)
        check(bookmarks, "return await pending === 'unavailable' && !(\(has))")
        check(selection, "finish(); return client.signal.aborted && !window.webkit?.messageHandlers?.atlasSDK")
        toggle(providerID, .on)
        let restored = live(providerID)
        precondition(restored !== selection)
        check(bookmarks, read)
        panel(providerID)!.close()
        check(bookmarks, "return !(\(has))")
        let reopened = open(providerID)
        check(bookmarks, read)
        print("PASS disable during request, abort, resume and close")

        suspend(reopened)
        toggle("dev.bookmarks", .off)
        check(reopened, """
            while(!window.cancelled) await new Promise(r=>setTimeout(r,20))
            finish()
            return !client.signal.aborted
        """)
        let previous = bookmarks
        toggle("dev.bookmarks", .on)
        bookmarks = live("dev.bookmarks")
        precondition(bookmarks !== previous && previous.superview == nil)
        check(previous, "return client.signal.aborted && !window.webkit?.messageHandlers?.atlasSDK")
        check(reopened, "await client.emit('atlas.selection.changed',3); return true")
        check(bookmarks, """
            while(!events.length) await new Promise(r=>setTimeout(r,20))
            return events.join(',') === '3'
        """)
        check(bookmarks, read)
        print("PASS caller disabled, provider signal cancelled and one fresh subscription")

        if !sandbox {
            let host = PluginHost(binaries: binaries, state: state)
            func update(_ rollback: Bool) {
                var done = false
                Task { @MainActor in
                    do {
                        if rollback {
                            _ = try await host.run("rollback", ["id":"dev.bookmarks"])
                        } else {
                            let file = state.deletingLastPathComponent().appendingPathComponent("dev.bookmarks.atlasplugin")
                            let sidecar = file.deletingPathExtension().appendingPathExtension("mcp.json")
                            var data = try JSONSerialization.jsonObject(with: Data(contentsOf: sidecar)) as! [String:Any]
                            data["grants"] = ["on":["dev.selection.changed"]]
                            try JSONSerialization.data(withJSONObject: data).write(to: sidecar)
                            let preview = try await host.localPreview(file)
                            _ = try await host.run("localInstall", ["path":file.path, "approval":preview.approval!])
                        }
                        done = true
                    } catch { fatalError(error.localizedDescription) }
                }
                wait("Установка прав") { done }
            }
            func reload() {
                let prior = bookmarks
                manager.show(from: nil)
                wait("Обновление правил обмена") {
                    if let failure = panel("dev.bookmarks")?.failure { fatalError(failure) }
                    return !manager.busy && prior.superview == nil
                }
                bookmarks = live("dev.bookmarks")
                precondition(prior !== bookmarks && live(providerID) === reopened)
                check(prior, "return client.signal.aborted && !window.webkit?.messageHandlers?.atlasSDK")
            }
            suspend(reopened)
            update(false)
            check(reopened, "finish(); return true")
            check(bookmarks, "return await pending === 'unavailable'")
            reload()
            check(bookmarks, """
                try { await client.invoke('dev.selection.inspect',null); return false }
                catch (error) { return error.code === 'denied' }
            """)
            check(reopened, "await client.emit('dev.selection.changed',4); return true")
            check(bookmarks, """
                while(!events.length) await new Promise(r=>setTimeout(r,20))
                return events.join(',') === '4'
            """)
            update(true)
            reload()
            check(bookmarks, read)
            print("PASS local grants revoked in flight, provider retained, subscription retained and rights rollback")
        }

        suspend(reopened)
        var database: OpaquePointer?
        precondition(sqlite3_open_v2(state.appendingPathComponent("library.sqlite3").path, &database,
                                     SQLITE_OPEN_READWRITE, nil) == SQLITE_OK)
        precondition(sqlite3_exec(database, "UPDATE records SET rev=8", nil, nil, nil) == SQLITE_OK)
        sqlite3_close(database)
        check(reopened, "finish(); return true")
        check(bookmarks, "return await pending === 'unavailable'")
        print("PASS late reply rejected after revision change")
        manager.closePanel()
        manager.close()
    }
}
