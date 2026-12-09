import Foundation
import QuailClient

/// The node binary the stub helpers run under: the usual Homebrew and system paths, then every directory on PATH.
/// Nil when there is none, and the process tests are skipped with a message rather than failing.
let nodeURL: URL? = {
    let fixed = ["/opt/homebrew/bin/node", "/usr/local/bin/node"]
    let pathDirectories = (ProcessInfo.processInfo.environment["PATH"] ?? "").split(separator: ":").map(String.init)
    let candidates = fixed + pathDirectories.map { "\($0)/node" }
    return candidates.first { FileManager.default.isExecutableFile(atPath: $0) }.map(URL.init(fileURLWithPath:))
}()

/// The stub helper script, found beside this file so the tests need no bundle resources.
let stubScriptURL = URL(fileURLWithPath: #filePath)
    .deletingLastPathComponent()
    .appendingPathComponent("Stubs/helper-stub.mjs")

/// A launch of the stub in the given mode. `extra` follows the mode as further arguments.
func stubLaunch(_ mode: String, extra: [String] = []) -> HelperLaunch {
    HelperLaunch(
        executable: nodeURL ?? URL(fileURLWithPath: "/usr/bin/env"),
        arguments: [stubScriptURL.path, mode] + extra,
        environment: ["PATH": "/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin"]
    )
}

/// The error an operation threw, when it threw a ClientError; nil when it succeeded or threw something else.
func clientError(_ operation: () async throws -> some Any) async -> ClientError? {
    do {
        _ = try await operation()
        return nil
    } catch {
        return error as? ClientError
    }
}

/// Reads messages until the helper's `.exited` and returns its exit code; nil if the stream ends without one.
func exitCode(of connection: HelperConnection) async -> Int32? {
    for await message in connection.messages {
        if case .exited(let code) = message { return code }
    }
    return nil
}

/// A temporary file path that no other test uses.
func temporaryPath(_ name: String) -> String {
    FileManager.default.temporaryDirectory
        .appendingPathComponent("quail-client-\(UUID().uuidString)-\(name)")
        .path
}
