
let probeApp = NSApplication.shared
probeApp.setActivationPolicy(.prohibited)
probeApp.finishLaunching()
let owner=AtlasApp()

struct ProbeFailure:LocalizedError {
  let context:String
  var errorDescription:String? {context}
}
func expect(_ ok:Bool,_ context:String)throws {
  if !ok {throw ProbeFailure(context:context)}
}

extension AtlasWindow {
  @MainActor func workspace(_ request:[String:Any]) async throws -> [String:Any] {
    guard let reply=try await web.callAsyncJavaScript(
        "return await window.webkit.messageHandlers.atlasPlugins.postMessage(request)",
        arguments:["request":request],in:nil,contentWorld:.page) as? [String:Any] else {
      throw ProbeFailure(context:"No native reply")
    }
    if let error=reply["error"] as? String {throw ProbeFailure(context:error)}
    return reply
  }
  @MainActor func waitFor(_ expression:String) async throws {
    for _ in 0..<120 {
      if let value=try? await web.evaluateJavaScript("Boolean("+expression+")") as? Bool, value {return}
      try await Task.sleep(nanoseconds:100_000_000)
    }
    throw ProbeFailure(context:"Did not reach \(expression)")
  }
  @MainActor func capture(_ path:URL) async throws {
    let image=try await web.takeSnapshot(configuration:nil)
    if let tiff=image.tiffRepresentation,let rep=NSBitmapImageRep(data:tiff),
       let png=rep.representation(using:.png,properties:[:]) {
      try png.write(to:path)
    }
  }
}

extension AtlasApp {
  @MainActor func exercise() async throws {
    let args=CommandLine.arguments
    let base=URL(string:args[1])!
    origin=base
    libraryStarted=true
    let state=profileDirectory()!
    let test=URL(fileURLWithPath:args[3],isDirectory:true)
    let target=test.appendingPathComponent("state",isDirectory:true).resolvingSymlinksInPath()
    try expect(state.resolvingSymlinksInPath().path==target.path,"wrong profile")
    let host=PluginHost(binaries:binaries!,state:state)
    let demo=URL(fileURLWithPath:args[2],isDirectory:true)
    let manager=managerForProfile()!
    for id in ["dev.editor","dev.export"] {
      let watch=id=="dev.export"
      let url=try LocalPlugin.source(watch ? test.appendingPathComponent("project") : demo.appendingPathComponent(id+".atlasplugin"))
      let local=try await host.localPreview(url)
      try await manager.installLocal(local,from:url,watch:watch)
      let current=try await host.currentExtension(id,local.sha256)
      if watch {
        func replace(_ label:String) throws {
          for suffix in ["atlasplugin","mcp.json"] {
            let bytes=try Data(contentsOf:test.appendingPathComponent(label+"."+suffix))
            try bytes.write(to:url.deletingPathExtension().appendingPathExtension(suffix),options:.atomic)
          }
        }
        try replace("broken")
        for _ in 0..<90 {
          let list=try await manager.workspaceRequest(["action":"list"],window:manager.window!,selection:{nil})
          if (list["notice"] as? String)?.contains("не прошла")==true {break}
          try await Task.sleep(nanoseconds:100_000_000)
        }
        let failed=try await manager.workspaceRequest(["action":"list"],window:manager.window!,selection:{nil})
        try expect((failed["notice"] as? String)?.contains("не прошла")==true,"unreported build failure")
        _=try await host.currentExtension(id,local.sha256)
        try replace("rebuilt")
        let next=try await host.localPreview(url)
        for _ in 0..<90 {
          if (try? await host.currentExtension(id,next.sha256)) != nil {break}
          try await Task.sleep(nanoseconds:100_000_000)
        }
        _=try await host.currentExtension(id,next.sha256)
        print("PASS retained old code after broken rebuild, automatically loaded corrected folder")
      }
      if id=="dev.editor" {
        let file=test.appendingPathComponent("test.note")
        let bytes=Data("Привет\n".utf8)
        try bytes.write(to:file)
        let win=NSWindow(contentRect:NSRect(x:0,y:0,width:700,height:500),styleMask:[.titled],backing:.buffered,defer:false)
        let editor=LocalPluginView(current)
        try await editor.edit(file,in:win) { _ = try await host.currentExtension(id,local.sha256) }
        guard let view=win.contentView?.subviews.last?.subviews.compactMap({$0 as? WKWebView}).first else {
          throw ProbeFailure(context:"No editor")
        }
        let text=try await view.callAsyncJavaScript("""
        const field=document.querySelector('textarea');const before=field.value;
        field.value='Исправлено';field.dispatchEvent(new Event('input',{bubbles:true}));return before
        """, arguments:[:],in:nil,contentWorld:.defaultClient)
        try expect(text as? String=="Привет\n","initial text")
        try await editor.save()
        try expect(try String(contentsOf:file,encoding:.utf8)=="Исправлено","save")
        try bytes.write(to:file)
        do {try await editor.save();throw ProbeFailure(context:"overwrote concurrent edit")}
        catch is PluginFailure {}
        try expect(try Data(contentsOf:file)==bytes,"file conflict")
        editor.closeEditor()
      }
    }
    print("PASS local trial, isolated editor, save and concurrent change")
    let controller=AtlasWindow(owner:self)
    windows=[controller]
    controller.start(origin:base,page:URL(string:"/index.html?library",relativeTo:base)?.absoluteURL)
    try await controller.waitFor("window.atlasExtensions && document.readyState==='complete' && document.querySelector('#hub-stream')")
    let list=try await controller.workspace(["action":"list"])
    guard let rows=list["plugins"] as? [[String:Any]] else {throw ProbeFailure(context:"no list")}
    try expect(rows.contains{$0["id"] as? String=="dev.editor" && $0["local"] as? Bool==true},"editor missing")
    let before=NSApp.windows.filter(\.isVisible).count
    controller.openPluginSettings()
    try await controller.waitFor("document.querySelectorAll('dialog[open]').length===1 && document.querySelector('#atlasPreferences[open] [role=switch]')?.getBoundingClientRect().width>0 && document.querySelector('#atlasPreferences[open]')?.innerText.includes('dev.editor') && document.querySelector('#atlasPreferences[open]').getAnimations().every(x=>x.playState!=='running')")
    try expect(before==NSApp.windows.filter(\.isVisible).count,"unexpected window")
    if let folder=ProcessInfo.processInfo.environment["ATLAS_SHOTS"] {
      try await controller.capture(URL(fileURLWithPath:folder).appendingPathComponent("plugins-native.png"))
    }
    _=try await controller.workspace(["action":"mcp","mode":"app-only"])
    let prefs=try await controller.workspace(["action":"layout","layout":["side":"right"]])
    try expect(prefs["mcpMode"] as? String=="app-only","MCP setting")
    _=try await controller.workspace(["action":"set","id":"dev.editor","enabled":false])
    _=try await controller.workspace(["action":"set","id":"dev.editor","enabled":true])
    print("PASS native settings, layout, MCP and local toggle")
    controller.start(origin:base,page:URL(string:"/index.html?item=test-workspace#frame=first",relativeTo:base)?.absoluteURL)
    try await controller.waitFor("window.atlasHost?.pluginTarget?.()?.screen==='first'")
    let run=["action":"run","id":"dev.export","command":"dev.export.save"]
    let result=try await controller.workspace(run)
    try expect((result["output"] as? String)?.contains("Title")==true,"export")
    _=try await controller.workspace(["action":"set","id":"dev.export","enabled":false])
    var denied=false
    do {_=try await controller.workspace(run)}catch {denied=true}
    try expect(denied,"disabled export")
    let restored=try await controller.workspace(["action":"set","id":"dev.export","enabled":true])
    try expect((restored["layout"] as? [String:Any])?["side"] as? String=="right","lost layout")
    func exported(_ row:[String:Any]) throws -> NSDictionary {
      guard let output=row["output"] as? String,let object=try JSONSerialization.jsonObject(with:Data(output.utf8)) as? NSDictionary else {
        throw ProbeFailure(context:"expected a JSON selection")
      }
      return object
    }
    let first=try exported(result),again=try await exported(controller.workspace(run))
    try expect(first==again && first["screen"] as? String=="first" && first["document"] as? String=="test-workspace","restored export")
    print("PASS selection export, safe disable, same board and one restored command")
    controller.start(origin:base,page:URL(string:"/index.html?item=demo#frame=note-1",relativeTo:base)?.absoluteURL)
    try await controller.waitFor("window.atlasHost?.pluginTarget?.()?.screen==='note-1'")
    let edit=try await controller.workspace(["action":"editElement","id":"dev.editor","command":"dev.editor.edit","screen":"note-1"])
    try expect(edit["opened"] as? Bool==true,"board editor")
    guard let win=controller.window,let ui=win.contentView?.subviews.last,
          let view=ui.subviews.compactMap({$0 as? WKWebView}).first else {throw ProbeFailure(context:"No board editor")}
    try expect(!controller.windowShouldClose(win),"Cmd+W left a hidden editor")
    let source=try await view.callAsyncJavaScript("""
    const field=document.querySelector('textarea');const before=field.value;
    field.value='Готово';field.dispatchEvent(new Event('input',{bubbles:true}));return before
    """,arguments:[:],in:nil,contentWorld:.defaultClient)
    try expect(source as? String=="Уточнить время доставки","wrong embedded document")
    _=try await controller.workspace(["action":"set","id":"dev.editor","enabled":false,"disposition":"finish"])
    try expect(canClose(win),"stale editor blocks close")
    print("PASS embedded file, Cmd+W, save before disable")
  }
}
Task { @MainActor in
  do {try await owner.exercise();exit(0)}
  catch {FileHandle.standardError.write(Data(("FAIL "+error.localizedDescription+"\n").utf8));exit(1)}
}
probeApp.run()
