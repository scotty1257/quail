import Foundation
import QuailClient
import QuailProtocol
import Testing

/// The repo's built helper, dist/desktop-helper.js (`npm run build`). The stub tests check the client's rules; these
/// check that the client and the real TypeScript helper agree over real pipes.
private let repoRoot = URL(fileURLWithPath: #filePath)
    .deletingLastPathComponent()
    .deletingLastPathComponent()
    .deletingLastPathComponent()
    .deletingLastPathComponent()
    .deletingLastPathComponent()
private let helperScript = repoRoot.appendingPathComponent("dist/desktop-helper.js")
private let helperBuilt = FileManager.default.fileExists(atPath: helperScript.path) && nodeURL != nil

/// A helper with its own HOME and quail folders, and an Ollama address nothing listens on: nothing here touches the
/// developer's real quail data or calls a model.
private func realHelper(in home: URL) -> HelperLaunch {
    HelperLaunch(
        executable: nodeURL ?? URL(fileURLWithPath: "/usr/bin/env"),
        arguments: [helperScript.path],
        environment: [
            "PATH": "/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin",
            "HOME": home.path,
            "XDG_CONFIG_HOME": home.appendingPathComponent(".config").path,
            "XDG_DATA_HOME": home.appendingPathComponent(".local/share").path,
            "QUAIL_CONFIG_DIR": home.appendingPathComponent("config").path,
            "QUAIL_DATA_DIR": home.appendingPathComponent("data").path,
            "OLLAMA_HOST": "127.0.0.1:9",
        ],
        currentDirectory: home
    )
}

@Suite(.enabled(if: helperBuilt, "dist/desktop-helper.js is not built (npm run build) or node is missing"))
struct RealHelperTests {
    @Test func opensListsCommandsAndClosesASessionWithTheRealHelper() async throws {
        let home = URL(fileURLWithPath: temporaryPath("home"))
        try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: home) }

        let connection = HelperConnection(launch: realHelper(in: home))
        let ready = try await connection.start(clientName: "QuailClientTests", clientVersion: "0")
        #expect(ready.major == ProtocolVersion.major)
        #expect(ready.maxFrameBytes == ProtocolVersion.maxFrameBytes)

        let opened = try await connection.request("session.open", ["cwd": .string(home.path), "mode": .string("chat")])
        guard case .ok(let session) = opened, let sessionId = session["sessionId"]?.stringValue else {
            Issue.record("session.open failed: \(opened)")
            return
        }

        let commands = try await connection.request("command.list", [:])
        guard case .ok(let list) = commands, case .array(let entries)? = list["commands"] else {
            Issue.record("command.list failed: \(commands)")
            return
        }
        #expect(!entries.isEmpty)

        let busy = try await connection.request("session.open", ["cwd": .string(home.path)])
        #expect(busy == .error(code: .busy, message: busy.errorMessage))

        let closed = try await connection.request("session.close", ["sessionId": .string(sessionId)])
        #expect(closed == .ok(["closed": .bool(true)]))

        await connection.stop()
        #expect(await exitCode(of: connection) == 0)
    }
}

extension ReplyOutcome {
    fileprivate var errorMessage: String {
        if case .error(_, let message) = self { return message }
        return ""
    }
}
