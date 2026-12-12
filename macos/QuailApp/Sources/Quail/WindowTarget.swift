import Foundation
import QuailProtocol

/// What a conversation window shows: a folder in a mode. Windows are identified by it, so opening a folder that is
/// already open in that mode brings its window forward instead of starting a second engine, and the windows that were
/// open come back when the app relaunches.
///
/// `continueLast` asks for the folder's latest saved conversation instead of a new one. `sessionId` is the
/// conversation the window shows once it has opened one; it is written back into the window's value, which macOS
/// saves, so a relaunch resumes that conversation instead of starting an empty one. Neither is part of the window's
/// identity: continuing a folder whose window is open brings that window forward.
struct SessionTarget: Codable, Hashable, Sendable {
    var path: String
    var mode: String
    var continueLast = false
    var sessionId: String?

    init(folder: URL, mode: String, continueLast: Bool = false) {
        path = Self.canonicalPath(folder)
        self.mode = mode
        self.continueLast = continueLast
    }

    var folder: URL { URL(fileURLWithPath: path, isDirectory: true) }

    /// The folder as the terminal records it: `cd x && quail` saves the real path (/private/tmp, not /tmp), and
    /// continuing looks sessions up by that path. A folder that can't be resolved keeps its standardized path.
    static func canonicalPath(_ folder: URL) -> String {
        let standardized = folder.standardizedFileURL.path
        guard let resolved = realpath(standardized, nil) else { return standardized }
        defer { free(resolved) }
        return String(cString: resolved)
    }

    static func == (a: SessionTarget, b: SessionTarget) -> Bool {
        a.path == b.path && a.mode == b.mode
    }

    func hash(into hasher: inout Hasher) {
        hasher.combine(path)
        hasher.combine(mode)
    }

    private enum CodingKeys: String, CodingKey { case path, mode, continueLast, sessionId }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        path = try c.decode(String.self, forKey: .path)
        mode = try c.decode(String.self, forKey: .mode)
        // Stored before continuing, or remembering the conversation, existed.
        continueLast = try c.decodeIfPresent(Bool.self, forKey: .continueLast) ?? false
        sessionId = try c.decodeIfPresent(String.self, forKey: .sessionId)
    }

    /// The `session.open` parameters for this window: its own conversation when it has one, otherwise a new one or
    /// the folder's latest (`continueLast`).
    var openParams: [String: JSONValue] {
        var params: [String: JSONValue] = ["cwd": .string(path), "mode": .string(mode)]
        if let sessionId { params["resume"] = .string(sessionId) } else { params["continue"] = .bool(continueLast) }
        return params
    }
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

    /// Records a folder as opened. The list remembers folders, not how they were opened, so it drops `continueLast`
    /// and the conversation.
    static func add(_ target: SessionTarget) {
        var target = target
        target.continueLast = false
        target.sessionId = nil
        let current = decode(UserDefaults.standard.string(forKey: key) ?? "")
        UserDefaults.standard.set(encode(adding(target, to: current)), forKey: key)
    }

    static func remove(_ target: SessionTarget) {
        let current = decode(UserDefaults.standard.string(forKey: key) ?? "")
        UserDefaults.standard.set(encode(current.filter { $0.path != target.path }), forKey: key)
    }

    static func clear() {
        UserDefaults.standard.removeObject(forKey: key)
    }
}

/// What ⌘Q asks when turns are still running, as Terminal asks about running processes. Nil when nothing runs.
enum QuitPrompt {
    static func text(working: Int) -> (title: String, detail: String)? {
        guard working > 0 else { return nil }
        let windows = working == 1 ? "1 window" : "\(working) windows"
        return (
            "Quail is still working in \(windows).",
            "Quitting stops the work in progress. Each conversation is saved up to the point where it stops."
        )
    }
}

/// Folders handed to the app by the Dock, Open With or `open -a Quail`, waiting to be opened. The app delegate can't
/// open a SwiftUI window itself, so it queues them here: an open window takes them all, and when there is none the
/// menu bar's `openWindow` (`opener`) opens them.
@MainActor @Observable
final class OpenRequests {
    static let shared = OpenRequests()

    private(set) var pending: [SessionTarget] = []

    /// Queues the folders among `urls` (a dropped file is ignored), each for Code mode.
    func add(_ urls: [URL]) {
        pending += Self.folderTargets(urls)
    }

    /// The queued targets, emptying the queue so only one window opens them.
    func take() -> [SessionTarget] {
        defer { pending = [] }
        return pending
    }

    /// Opens a window for a target; set from the menu bar's commands, which SwiftUI builds at launch, before any
    /// window exists.
    @ObservationIgnored var opener: ((SessionTarget) -> Void)?

    /// Opens whatever no window has taken. Launched cold with a folder, SwiftUI opens no window (the app's scene
    /// handles no external events), so nothing else would take the queue and the app would show nothing.
    func openUnclaimed() {
        guard let opener else { return }
        for target in take() { opener(target) }
    }

    nonisolated static func folderTargets(_ urls: [URL]) -> [SessionTarget] {
        urls.filter { url in
            var isDirectory: ObjCBool = false
            return url.isFileURL && FileManager.default.fileExists(atPath: url.path, isDirectory: &isDirectory)
                && isDirectory.boolValue
        }
        .map { SessionTarget(folder: $0, mode: "code") }
    }
}
