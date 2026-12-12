import Foundation
import QuailClient

/// Finds the engine the app runs, and the environment to run it in.
///
/// A Finder-launched app has no developer PATH, so the engine's location is fixed when the app is built
/// (scripts/build-mac-app.mjs), in one of two layouts:
/// - a release build carries its own Node and node_modules in `Contents/Resources/helper`, started by `run.sh`;
/// - a development build carries `Contents/Resources/helper.json`, naming the Node and the `dist/desktop-helper.js`
///   of the checkout it was built from.
/// `QUAIL_HELPER_NODE` and `QUAIL_HELPER_SCRIPT` override both, for `swift run` during development.
enum HelperLocator {
    struct NotFound: Error, LocalizedError {
        let detail: String
        var errorDescription: String? {
            "Quail can't find its engine (\(detail)). Rebuild the app with `node scripts/build-mac-app.mjs`."
        }
    }

    static func launch(cwd: URL) throws -> HelperLaunch {
        let environment = helperEnvironment()
        let (executable, arguments) = try locate(environment: ProcessInfo.processInfo.environment)
        return HelperLaunch(executable: executable, arguments: arguments, environment: environment, currentDirectory: cwd)
    }

    /// Which engine the app runs, in words, for Settings.
    static func describe() -> String {
        guard let (executable, arguments) = try? locate(environment: ProcessInfo.processInfo.environment) else {
            return "No engine found. Rebuild the app with npm run mac:app."
        }
        if arguments.isEmpty { return "The engine bundled in the app" }
        return "\(arguments[0]) with \(executable.path)"
    }

    private static func locate(environment: [String: String]) throws -> (URL, [String]) {
        if let node = environment["QUAIL_HELPER_NODE"], let script = environment["QUAIL_HELPER_SCRIPT"] {
            return (URL(fileURLWithPath: node), [script])
        }
        let resources = Bundle.main.resourceURL ?? Bundle.main.bundleURL
        let runScript = resources.appendingPathComponent("helper/run.sh")
        if FileManager.default.isExecutableFile(atPath: runScript.path) {
            return (runScript, [])
        }
        let manifest = resources.appendingPathComponent("helper.json")
        guard let data = try? Data(contentsOf: manifest),
            let json = try? JSONSerialization.jsonObject(with: data) as? [String: String],
            let node = json["node"], let script = json["script"]
        else {
            throw NotFound(detail: "no helper in \(resources.path)")
        }
        guard FileManager.default.isExecutableFile(atPath: node) else { throw NotFound(detail: "no Node at \(node)") }
        guard FileManager.default.fileExists(atPath: script) else { throw NotFound(detail: "no helper at \(script)") }
        return (URL(fileURLWithPath: node), [script])
    }

    /// The app's environment with the usual tool folders added to PATH. Launched from Finder, PATH is only the system
    /// folders, and the engine runs git, rg and the project's own tools through it. Colour is off (NO_COLOR,
    /// FORCE_COLOR=0): the app shows tool output as plain text, so escape codes would only show up as noise.
    static func helperEnvironment(
        base: [String: String] = ProcessInfo.processInfo.environment, home: String = NSHomeDirectory()
    ) -> [String: String] {
        var environment = base
        environment["NO_COLOR"] = "1"
        environment["FORCE_COLOR"] = "0"
        let extra = ["/opt/homebrew/bin", "/usr/local/bin", "\(home)/.local/bin"]
        let current = (environment["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin").split(separator: ":").map(String.init)
        environment["PATH"] = (extra.filter { !current.contains($0) } + current).joined(separator: ":")
        return environment
    }
}

/// The last engine failure, kept in ~/Library/Logs/Quail/helper.log so Settings can show it and Finder (or Console)
/// can open it: the window's error says what happened in a sentence, and the engine's own output says why.
struct HelperLog {
    let directory: URL
    var file: URL { directory.appendingPathComponent("helper.log") }

    static func defaultDirectory(home: String = NSHomeDirectory()) -> URL {
        URL(fileURLWithPath: home, isDirectory: true).appendingPathComponent("Library/Logs/Quail", isDirectory: true)
    }

    static let standard = HelperLog(directory: defaultDirectory())

    /// Replaces the log with this failure: when, in which folder, the reason shown, and the engine's stderr.
    func record(folder: String, reason: String, stderr: String, at date: Date = Date()) throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let text = [
            "\(ISO8601DateFormatter().string(from: date))  \(folder)",
            reason,
            "",
            "Engine output (stderr):",
            stderr.trimmingCharacters(in: .whitespacesAndNewlines),
        ].joined(separator: "\n")
        try (text + "\n").write(to: file, atomically: true, encoding: .utf8)
    }

    /// The log's last `lines` lines, or nil when there is no log.
    func tail(lines: Int) -> String? {
        guard let text = try? String(contentsOf: file, encoding: .utf8) else { return nil }
        let all = text.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        let trimmed = all.last == "" ? Array(all.dropLast()) : all
        return trimmed.suffix(lines).joined(separator: "\n")
    }
}
