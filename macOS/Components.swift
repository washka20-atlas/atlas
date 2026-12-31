import Foundation

/// Shared downloads are addressed and authenticated by the application, not by plugin metadata.
final class AppComponents {
    struct Entry: Decodable {
        let file, sha256: String
        let size: Int
    }
    private let state: URL
    private let core: URL
    private let entries: [String:Entry]
    private let label: (String,String) -> String
    private(set) var ready = Set<String>()
    private var directory: URL { state.appendingPathComponent("Components") }
    var hasFiles: Bool {
        let files=FileManager.default
        let rows=(try? files.contentsOfDirectory(atPath:directory.path)) ?? []
        if rows.contains(where:{ $0 == ".install" || $0.hasPrefix("desktop-") || $0.hasPrefix("team-") }) { return true }
        let staging=state.appendingPathComponent("PluginDownloads")
        return (try? files.contentsOfDirectory(atPath:staging.path))?.contains{
            $0.range(of:"^[0-9a-f]{64}\\.atlasplugin(\\.sig)?$",options:.regularExpression) != nil
        } == true
    }

    init(state:URL, binaries:URL, label:@escaping (String,String) -> String) throws {
        self.state=state
        self.label=label
        core=binaries.appendingPathComponent("atlas-core")
        let path=binaries.deletingLastPathComponent().appendingPathComponent("Resources/Components.json")
        entries=try JSONDecoder().decode([String:Entry].self,from:Data(contentsOf:path))
        guard Set(entries.keys)==["desktop","team"], entries.values.allSatisfy({
            $0.size>0 && $0.size<=128*1024*1024 && $0.sha256.count==64 &&
            $0.sha256.allSatisfy(\.isHexDigit) && !$0.file.contains("/") && !$0.file.contains("..")
        }) else { throw CocoaError(.fileReadCorruptFile) }
    }
    static func required(_ ids:Set<String>)->Set<String> {
        // Third-party selection packages and text editors run in isolated local WebKit views.
        if !ids.contains(where: { $0.hasPrefix("atlas.") && $0 != "atlas.selection" }) { return [] }
        return ids.contains("atlas.team") ? ["team","desktop"] : ["desktop"]
    }
    var desktop:URL? {
        guard let entry=entries["desktop"],ready.contains("desktop") else{return nil}
        return directory.appendingPathComponent("desktop-"+entry.sha256)
    }
    func missingBytes(_ ids:Set<String>)->Int64 {
        Self.required(ids).subtracting(ready).reduce(0){$0 + Int64(entries[$1]?.size ?? 0)}
    }
    func info(_ ids:Set<String>)->String {
        let missing=Self.required(ids).subtracting(ready)
        if missing.isEmpty { return "" }
        let amount=ByteCountFormatter.string(fromByteCount:missingBytes(ids),countStyle:.file)
        if missing.count==2 {return label("Для документов и связи нужно скачать ещё \(amount).","Documents and sync need an additional \(amount).")}
        if missing.contains("team"){return label("Для связи нужно скачать ещё \(amount).","Sync needs an additional \(amount).")}
        return label("Для документов нужно скачать ещё \(amount).","Documents need an additional \(amount).")
    }
    private func run(_ args:[String]) async throws -> Data {
        let executable=core,db=state.appendingPathComponent("library.sqlite3")
        return try await Task.detached {
            let process=Process(),out=Pipe()
            process.executableURL=executable
            process.arguments=[db.path,"components"]+args
            process.standardOutput=out
            process.standardInput=FileHandle.nullDevice
            process.standardError=FileHandle.nullDevice
            try process.run()
            let data=out.fileHandleForReading.readDataToEndOfFile()
            process.waitUntilExit()
            guard process.terminationStatus==0 else {throw CocoaError(.fileReadCorruptFile)}
            return data
        }.value
    }
    @MainActor func inspect() async throws {
        let data=try await run(["status"])
        ready=try JSONDecoder().decode(Set<String>.self,from:data)
    }
    @MainActor func ensure(_ ids:Set<String>) async throws {
        let required=Self.required(ids)
        if required.isEmpty {return}
        try await inspect()
        for key in required.subtracting(ready).sorted() {
            guard let entry=entries[key],let version=Bundle.main.object(forInfoDictionaryKey:"CFBundleShortVersionString") as? String,
                  AtlasRelease.validVersion(version),entry.file=="Atlas-\(key)-\(version)-macOS-\(AtlasRelease.arch).tar.gz",
                  let url=URL(string:AtlasRelease.releases+"/download/v"+version+"/"+entry.file) else {throw CocoaError(.fileReadCorruptFile)}
            let configuration=URLSessionConfiguration.ephemeral
            configuration.urlCache=nil
            configuration.timeoutIntervalForResource=600
            let session=URLSession(configuration:configuration)
            defer { session.invalidateAndCancel() }
            do {
                let (archive,reply)=try await session.download(from:url)
                defer { try? FileManager.default.removeItem(at:archive) }
                guard let http=reply as? HTTPURLResponse,http.statusCode==200,
                      http.url?.scheme=="https",
                      try archive.resourceValues(forKeys:[.fileSizeKey]).fileSize==entry.size else{
                    throw URLError(.badServerResponse)
                }
                try Task.checkCancellation()
                _=try await run(["install",key,archive.path])
                ready.insert(key)
            } catch {
                throw PluginFailure(message:label("Не удалось скачать или проверить файлы. Проверьте сеть и свободное место, затем повторите.","Could not download or verify the files. Check your connection and free space, then try again."))
            }
        }
    }
    @MainActor func prune(_ ids:Set<String>) async throws {
        let keep=Self.required(ids)
        _=try await run(["prune"]+keep.sorted())
        ready.formIntersection(keep)
    }
}
