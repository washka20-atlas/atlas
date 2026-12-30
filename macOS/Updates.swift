import AppKit
import Sparkle

struct AtlasRelease: Codable, Equatable {
    let version: String
    let build: Int
    let en: [String]
    let ru: [String]

    #if arch(arm64)
    static let arch = "arm64"
    #else
    static let arch = "x86_64"
    #endif
    static let releases = "https://github.com/washka20-atlas/atlas/releases"
    // Installed clients require this exact DMG URL in the shared signed feed.
    private static let enclosureBase = "https://github.com/washka20/atlas/releases"

    var page: URL { URL(string: Self.releases + "/tag/v" + version)! }
    var download: String { Self.enclosureBase + "/download/v\(version)/Atlas-\(version)-macOS-\(Self.arch).dmg" }
    func notes(_ language: String) -> String {
        (language == "ru" ? ru : en).map { "• " + $0 }.joined(separator: "\n\n")
    }
    static func validVersion(_ version: String) -> Bool {
        version.range(of: #"^[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}\z"#, options: .regularExpression) != nil
    }
    func newer(than current: AtlasRelease) -> Bool {
        build > current.build && Self.validVersion(version) &&
        version.compare(current.version, options: .numeric) != .orderedAscending
    }

    static func published(_ item: SUAppcastItem) -> AtlasRelease? {
        guard item.signingValidationStatus == .succeeded, item.minimumOperatingSystemVersionIsOK,
              item.maximumOperatingSystemVersionIsOK, item.minimumUpdateVersionIsOK,
              item.arm64HardwareRequirementIsOK, item.isMacOsUpdate, !item.isDeltaUpdate,
              !item.isInformationOnlyUpdate, item.installationType == "application",
              let number = Int(item.versionString), number > 0 else { return nil }
        func lines(_ text: String?) -> [String] {
            String((text ?? "").prefix(12000)).components(separatedBy: "\n")
                .map { $0.trimmingCharacters(in: CharacterSet.whitespaces.union(CharacterSet(charactersIn: "•"))) }
                .filter { !$0.isEmpty }
        }
        let notes = lines(item.itemDescription)
        let ru = lines(item.propertiesDictionary["atlas:notesRU"] as? String)
        let result = AtlasRelease(version: item.displayVersionString, build: number, en: notes, ru: ru.isEmpty ? notes : ru)
        guard item.fileURL?.absoluteString == result.download else { return nil }
        return result
    }
}

// GitHub chooses the release tag. Only a signed Sparkle feed can supply installation metadata.
struct AtlasReleaseIndex: Decodable {
    struct Asset: Decodable {
        let name: String
        let state: String
    }
    let tag_name: String
    let prerelease: Bool
    let draft: Bool
    let assets: [Asset]

    static func betaVersion(in data: Data, current: String) throws -> String? {
        let entries = try JSONDecoder().decode([Self].self, from: data)
        var stable = current
        var beta: String?
        for entry in entries where !entry.draft && entry.tag_name.hasPrefix("v") {
            let version = String(entry.tag_name.dropFirst())
            guard AtlasRelease.validVersion(version) else { continue }
            if !entry.prerelease {
                if version.compare(stable, options:.numeric) == .orderedDescending { stable=version }
                continue
            }
            let uploaded = Set(entry.assets.filter { $0.state == "uploaded" }.map(\.name))
            let arch = AtlasRelease.arch
            guard uploaded.contains("atlas-\(arch).xml"),
                  uploaded.contains("Atlas-\(version)-macOS-\(arch).dmg") else { continue }
            if version.compare(beta ?? current, options:.numeric) == .orderedDescending { beta=version }
        }
        guard let beta, beta.compare(stable, options:.numeric) == .orderedDescending else { return nil }
        return beta
    }

    static func load(_ completion: @escaping (Data?) -> Void) {
        let url = URL(string:"https://api.github.com/repos/washka20-atlas/atlas/releases?per_page=30")!
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForResource = 10
        configuration.httpShouldSetCookies = false
        let session = URLSession(configuration:configuration)
        var request = URLRequest(url:url,cachePolicy:.reloadIgnoringLocalCacheData,timeoutInterval:8)
        request.setValue("application/vnd.github+json",forHTTPHeaderField:"Accept")
        request.setValue("Atlas-macOS-updater",forHTTPHeaderField:"User-Agent")
        session.dataTask(with:request) { data,response,error in
            let valid = error == nil && (response as? HTTPURLResponse)?.statusCode == 200 &&
                response?.url?.host == url.host && (data?.count ?? 0) <= 2_000_000
            DispatchQueue.main.async { completion(valid ? data : nil) }
        }.resume()
        session.finishTasksAndInvalidate()
    }
}

final class AtlasUpdates: NSObject, SPUUpdaterDelegate {
    private static let candidateKey = "AtlasSignedRelease"
    private static let interval: TimeInterval = 12 * 60 * 60
    private let defaults: UserDefaults?
    private let current: AtlasRelease
    private static let betaKey = "AtlasSignedBetaRelease"
    private var stable: AtlasRelease?
    private var beta: AtlasRelease?
    private var betaFeed: String?
    private var betaError = false
    private var betaEnabled: Bool { defaults?.bool(forKey:"AtlasBetaUpdates") == true }
    private var showingBeta: Bool {
        betaEnabled && !(betaError && stable != nil) && (beta?.build ?? 0) > (stable?.build ?? 0)
    }
    private var candidate: AtlasRelease? { showingBeta ? beta : stable }
    private let loadIndex: (@escaping (Data?) -> Void) -> Void
    private var timer: Timer?
    private var controller: SPUStandardUpdaterController?
    private var checking = false
    private var installing: Int?
    private var failure = ""
    var changed: (() -> Void)?
    var checkPlugins: (() -> Void)?

    init(testing: Bool, loadIndex: @escaping (@escaping (Data?) -> Void) -> Void = AtlasReleaseIndex.load) {
        self.loadIndex=loadIndex
        let bundle = Bundle.main
        let version = bundle.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? ""
        let build = Int(bundle.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "") ?? 0
        let notes = bundle.url(forResource: "ReleaseNotes", withExtension: "json")
            .flatMap { try? Data(contentsOf: $0) }
            .flatMap { try? JSONDecoder().decode(AtlasRelease.self, from: $0) }
        current = notes?.version == version && notes?.build == build ? notes! :
            AtlasRelease(version: version, build: build, en: [], ru: [])
        defaults = testing ? nil : .standard
        super.init()
        if let defaults {
            if let previous = defaults.string(forKey: "AtlasInstalledVersion"), previous != version {
                defaults.set(previous, forKey: "AtlasPreviousVersion")
            }
            defaults.set(version, forKey: "AtlasInstalledVersion")
            func cached(_ key: String) -> AtlasRelease? {
                guard let data=defaults.data(forKey:key),
                      let release=try? JSONDecoder().decode(AtlasRelease.self,from:data),
                      release.newer(than:current) else {
                    defaults.removeObject(forKey:key)
                    return nil
                }
                return release
            }
            stable=cached(Self.candidateKey)
            if betaEnabled { beta=cached(Self.betaKey) }
        }
    }

    private var automatic: Bool { !(defaults?.bool(forKey: "AtlasDisableUpdateChecks") ?? true) }
    private var lastChecked: Double { defaults?.double(forKey: "AtlasLastUpdateCheck") ?? 0 }
    func state(_ language: String) -> [String: Any] {
        ["version":current.version,"build":current.build,"automatic":automatic,
         "checking":checking,"installing":installing != nil,"available":candidate != nil,
         "betaEnabled":betaEnabled,"beta":showingBeta,"betaError":betaError,
         "latest":candidate?.version ?? "","notes":(candidate ?? current).notes(language),
         "lastChecked":lastChecked,"error":failure,
         "previousVersion":defaults?.string(forKey:"AtlasPreviousVersion") ?? ""]
    }

    func start() {
        guard defaults != nil, controller == nil else { return }
        let driver = SPUStandardUpdaterController(startingUpdater:false,updaterDelegate:self,userDriverDelegate:nil)
        do {
            try driver.updater.start()
            controller = driver
            schedule()
        } catch {
            failure = "unavailable"
            changed?()
        }
    }

    private func schedule() {
        timer?.invalidate()
        guard automatic, controller != nil else { return }
        let next = Date(timeIntervalSince1970: lastChecked / 1000).addingTimeInterval(Self.interval)
        let timer = Timer(fire: max(Date(),next),interval: Self.interval,repeats:true) { [weak self] _ in
            self?.begin(install:false)
        }
        timer.tolerance = 120
        self.timer = timer
        RunLoop.main.add(timer, forMode: .common)
    }

    func handle(_ action: String) {
        switch action {
        case "state": break
        case "check": begin(install:false); return
        case "install":
            guard candidate != nil else { changed?();return }
            begin(install:true); return
        case "release":
            if defaults != nil { NSWorkspace.shared.open((candidate ?? current).page) }
            return
        case "betaOn","betaOff":
            guard !checking, installing == nil else { changed?();return }
            defaults?.set(action == "betaOn",forKey:"AtlasBetaUpdates")
            if !betaEnabled {
                beta=nil
                defaults?.removeObject(forKey:Self.betaKey)
            }
            failure="";betaError=false
            if automatic { begin(install:false);return }
        case "enable","disable":
            defaults?.set(action == "disable",forKey:"AtlasDisableUpdateChecks")
            schedule()
        case "seen": defaults?.removeObject(forKey:"AtlasPreviousVersion")
        default: return
        }
        changed?()
    }

    private func begin(install: Bool) {
        guard let updater = controller?.updater else { failure="unavailable"; changed?();return }
        guard !checking, installing == nil, !updater.sessionInProgress, updater.canCheckForUpdates else {
            changed?();return
        }
        failure = ""
        if install {
            installing = candidate?.build
            betaFeed = showingBeta ? beta?.version : nil
            changed?()
            updater.checkForUpdates()
            return
        }
        betaError = false
        checking = true
        checkPlugins?()
        changed?()
        guard betaEnabled else { updater.checkForUpdateInformation();return }
        loadIndex { [weak self] data in
            guard let self else { return }
            if let data {
                do {
                    betaFeed = try AtlasReleaseIndex.betaVersion(in:data,current:current.version)
                    if betaFeed != beta?.version {
                        beta=nil
                        defaults?.removeObject(forKey:Self.betaKey)
                    }
                } catch { betaError=true }
            } else { betaError=true }
            updater.checkForUpdateInformation()
        }
    }

    func feedURLString(for updater: SPUUpdater) -> String? {
        guard let original=Bundle.main.object(forInfoDictionaryKey:"SUFeedURL") as? String else { return nil }
        guard let version=betaFeed, betaEnabled, AtlasRelease.validVersion(version) else {
            return original
        }
        // Derive the feed from the bundled URL, never from an asset URL returned by the API.
        let suffix="/latest/download/atlas-\(AtlasRelease.arch).xml"
        guard original.hasSuffix(suffix) else { return nil }
        return String(original.dropLast(suffix.count))+"/download/v\(version)/atlas-\(AtlasRelease.arch).xml"
    }

    func updater(_ updater: SPUUpdater, didFinishLoading appcast: SUAppcast) {
        guard appcast.signingValidationStatus == .succeeded, !appcast.items.isEmpty else {
            failure = "invalid"; return
        }
        let releases = appcast.items.compactMap(AtlasRelease.published)
        guard let next = releases.max(by: { $0.build < $1.build }),
              betaFeed == nil || (betaEnabled && next.version == betaFeed) else { failure = "invalid"; return }
        defaults?.set(Date().timeIntervalSince1970 * 1000,forKey:"AtlasLastUpdateCheck")
        let preview = betaFeed != nil
        if next.newer(than:current), next.build >= ((preview ? beta : stable)?.build ?? 0) {
            if preview { beta=next } else { stable=next }
            defaults?.set(try? JSONEncoder().encode(next),forKey:preview ? Self.betaKey : Self.candidateKey)
        }
    }

    func updater(_ updater: SPUUpdater, shouldProceedWithUpdate item: SUAppcastItem, updateCheck: SPUUpdateCheck) throws {
        guard let next = AtlasRelease.published(item), next.newer(than: current),
              betaFeed == nil || (betaEnabled && next.version == betaFeed),
              next.build >= ((betaFeed != nil ? beta : stable)?.build ?? 0),
              updateCheck == .updateInformation || next.build == installing else {
            failure = "invalid"
            throw NSError(domain:"local.artifactcanvas.Atlas",code:1,
                          userInfo:[NSLocalizedDescriptionKey:"Recheck the signed Atlas release before installing."])
        }
    }

    func updater(_ updater: SPUUpdater, didFinishUpdateCycleFor updateCheck: SPUUpdateCheck, error: Error?) {
        if let error = error as NSError?, failure.isEmpty {
            if error.domain == SUSparkleErrorDomain {
                switch error.code {
                case 1001,4007,4008: break
                case 1003,1005,4012: failure="readOnly"
                case 1000,3001,3002,4006,4009: failure="invalid"
                case 1002,2001: failure="offline"
                default: failure="unavailable"
                }
            } else { failure = error.domain == NSURLErrorDomain ? "offline" : "unavailable" }
        }
        betaFeed=nil
        checking=false;installing=nil
        changed?()
    }
}
