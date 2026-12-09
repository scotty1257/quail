import Foundation

/// What a conversation window shows: a folder in a mode. Windows are identified by it, so opening a folder that is
/// already open in that mode brings its window forward instead of starting a second engine, and the windows that were
/// open come back when the app relaunches.
struct SessionTarget: Codable, Hashable, Sendable {
    var path: String
    var mode: String

    init(folder: URL, mode: String) {
        path = folder.standardizedFileURL.path
        self.mode = mode
    }

    var folder: URL { URL(fileURLWithPath: path, isDirectory: true) }
}

/// The words in a window's title bar.
enum WindowText {
    /// The folder's name, or the app's name in a window that hasn't opened one.
    static func title(folder: URL?) -> String {
        folder?.lastPathComponent ?? "Quail"
    }

    /// The mode, and the model once the engine has said which: "Code · ornith-1.5:9b".
    static func subtitle(mode: String, model: String) -> String {
        let name = modeName(mode)
        return model.isEmpty ? name : "\(name) · \(model)"
    }

    static func modeName(_ mode: String) -> String {
        switch mode {
        case "code": "Code"
        case "chat": "Chat"
        case "ask": "Ask"
        default: mode
        }
    }
}

/// Where quail keeps its config, found exactly as src/paths.ts finds it, so the app opens the file the engine reads.
enum QuailPaths {
    /// QUAIL_CONFIG_DIR, else $XDG_CONFIG_HOME/quail, else ~/.config/quail. Empty variables count as unset, as in
    /// the engine (`||`).
    static func configDirectory(environment: [String: String], home: String) -> URL {
        if let dir = environment["QUAIL_CONFIG_DIR"], !dir.isEmpty {
            return URL(fileURLWithPath: dir, isDirectory: true)
        }
        let base = environment["XDG_CONFIG_HOME"].flatMap { $0.isEmpty ? nil : $0 } ?? "\(home)/.config"
        return URL(fileURLWithPath: base, isDirectory: true).appendingPathComponent("quail", isDirectory: true)
    }

    static func configFile(environment: [String: String], home: String) -> URL {
        configDirectory(environment: environment, home: home).appendingPathComponent("config.toml")
    }

    /// The config file for this process.
    static var configFile: URL {
        configFile(environment: ProcessInfo.processInfo.environment, home: NSHomeDirectory())
    }
}

/// The folders opened recently with the mode each was opened in, newest first, for the launcher and File ▸ Open
/// Recent. Stored as one JSON string so a SwiftUI menu can observe it through @AppStorage.
enum RecentTargets {
    static let key = "recentTargets"
    static let limit = 8

    static func decode(_ stored: String) -> [SessionTarget] {
        guard let data = stored.data(using: .utf8),
            let targets = try? JSONDecoder().decode([SessionTarget].self, from: data)
        else { return [] }
        return targets
    }

    static func encode(_ targets: [SessionTarget]) -> String {
        guard let data = try? JSONEncoder().encode(targets) else { return "[]" }
        return String(decoding: data, as: UTF8.self)
    }

    /// `target` moved to the front; the same folder in another mode is replaced, so each folder appears once.
    static func adding(_ target: SessionTarget, to targets: [SessionTarget]) -> [SessionTarget] {
        Array(([target] + targets.filter { $0.path != target.path }).prefix(limit))
    }

    /// The stored targets whose folders still exist.
    static func all() -> [SessionTarget] {
        decode(UserDefaults.standard.string(forKey: key) ?? "")
            .filter { FileManager.default.fileExists(atPath: $0.path) }
    }

    static func add(_ target: SessionTarget) {
        let current = decode(UserDefaults.standard.string(forKey: key) ?? "")
        UserDefaults.standard.set(encode(adding(target, to: current)), forKey: key)
    }

    static func clear() {
        UserDefaults.standard.removeObject(forKey: key)
    }
}
