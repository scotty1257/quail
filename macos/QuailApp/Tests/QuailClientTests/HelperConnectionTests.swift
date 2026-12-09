import Foundation
import QuailClient
import QuailProtocol
import Testing

private let nodeReason = Comment(rawValue: "Node.js is not installed, so the stub helper cannot run")

private let stubCapabilities = ["session", "turn", "decision", "commands"]

@Test func startWithoutAHelperFileReportsLaunchFailed() async {
    let launch = HelperLaunch(
        executable: URL(fileURLWithPath: "/nonexistent/quail-helper"),
        arguments: [],
        environment: [:]
    )
    let error = await clientError { try await HelperConnection(launch: launch).start(clientName: "t", clientVersion: "0") }
    guard case .launchFailed = error else {
        Issue.record("Expected launchFailed, got \(String(describing: error))")
        return
    }
}

@Test func requestBeforeStartIsNotConnected() async {
    let connection = HelperConnection(launch: stubLaunch("ready"))
    let error = await clientError { try await connection.request("command.list", [:]) }
    #expect(error == .notConnected)
}

@Test(.enabled(if: nodeURL != nil, nodeReason))
func readyHelperConnectsAndDeliversEventsAndLogsInOrder() async throws {
    let connection = HelperConnection(launch: stubLaunch("ready"))
    let ready = try await connection.start(clientName: "test", clientVersion: "0.0.0")
    #expect(ready.major == 1)
    #expect(ready.minor == 0)
    #expect(ready.engineVersion == "1.0.0")
    #expect(ready.capabilities == stubCapabilities)
    #expect(ready.maxFrameBytes == 1_048_576)

    let outcome = try await connection.request("command.list", [:])
    #expect(outcome == .ok(["commands": .array([])]))

    var messages = connection.messages.makeAsyncIterator()
    guard case .event(let frame) = await messages.next() else {
        Issue.record("The first message was not an event")
        return
    }
    #expect(frame.sessionId == "s1")
    #expect(frame.seq == 1)
    #expect(frame.turnId == "t1")
    #expect(frame.body == .controller(kind: "turn.started", fields: [
        "kind": .string("turn.started"),
        "turnId": .string("t1"),
        "input": .string("hi"),
    ]))
    #expect(await messages.next() == .log(level: "info", text: "engine ready"))
    await connection.stop()
}

@Test(.enabled(if: nodeURL != nil, nodeReason))
func silentHelperTimesOutAndIsKilled() async throws {
    let pidFile = temporaryPath("silent.pid")
    let connection = HelperConnection(
        launch: stubLaunch("silent", extra: [pidFile]),
        handshakeTimeout: .milliseconds(500)
    )
    let error = await clientError { try await connection.start(clientName: "t", clientVersion: "0") }
    #expect(error == .handshakeTimedOut)

    #expect(await exitCode(of: connection) != nil)
    let pid = try #require(Int32(String(contentsOfFile: pidFile, encoding: .utf8)))
    #expect(kill(pid, 0) == -1 && errno == ESRCH)
    try? FileManager.default.removeItem(atPath: pidFile)
}

@Test(.enabled(if: nodeURL != nil, nodeReason))
func rejectingHelperReportsIncompatible() async throws {
    let connection = HelperConnection(launch: stubLaunch("reject"))
    let error = await clientError { try await connection.start(clientName: "t", clientVersion: "0") }
    #expect(error == .incompatible("old"))
    #expect(await exitCode(of: connection) == 1)
}

@Test(.enabled(if: nodeURL != nil, nodeReason))
func helperThatExitsMidRequestFailsTheRequestAndEndsTheStream() async throws {
    let connection = HelperConnection(launch: stubLaunch("crash"))
    _ = try await connection.start(clientName: "t", clientVersion: "0")
    let error = await clientError { try await connection.request("command.list", [:]) }
    #expect(error == .exited(code: 3))
    #expect(await exitCode(of: connection) == 3)
}

@Test(.enabled(if: nodeURL != nil, nodeReason))
func errorReplyCarriesItsCodeAndMessage() async throws {
    let connection = HelperConnection(launch: stubLaunch("error"))
    _ = try await connection.start(clientName: "t", clientVersion: "0")
    let outcome = try await connection.request("command.list", [:])
    #expect(outcome == .error(code: .busy, message: "The engine is busy."))
    await connection.stop()
}

@Test(.enabled(if: nodeURL != nil, nodeReason))
func duplicateReplyIsIgnoredAndLaterRequestsStillWork() async throws {
    let connection = HelperConnection(launch: stubLaunch("duplicate"))
    _ = try await connection.start(clientName: "t", clientVersion: "0")
    #expect(try await connection.request("command.list", [:]) == .ok(["commands": .array([])]))
    #expect(try await connection.request("command.list", [:]) == .ok(["commands": .array([])]))
    await connection.stop()
}

@Test(.enabled(if: nodeURL != nil, nodeReason))
func stderrFloodDoesNotStallTheHandshake() async throws {
    let connection = HelperConnection(launch: stubLaunch("flood"))
    let ready = try await connection.start(clientName: "t", clientVersion: "0")
    #expect(ready.engineVersion == "1.0.0")
    let stderr = await connection.recentStderr()
    #expect(!stderr.isEmpty)
    #expect(stderr.utf8.count <= 64 * 1024)
    await connection.stop()
}

@Test(.enabled(if: nodeURL != nil, nodeReason))
func stopEndsTheHelperWithinItsDeadline() async throws {
    let connection = HelperConnection(launch: stubLaunch("ready"))
    _ = try await connection.start(clientName: "t", clientVersion: "0")
    let started = ContinuousClock.now
    await connection.stop()
    #expect(started.duration(to: .now) < .seconds(6))
    #expect(await exitCode(of: connection) != nil)
}

@Test(.enabled(if: nodeURL != nil, nodeReason))
func frameSplitInsideAMultiByteCharacterIsReassembled() async throws {
    let connection = HelperConnection(launch: stubLaunch("split"))
    let ready = try await connection.start(clientName: "t", clientVersion: "0")
    #expect(ready.engineVersion == "é🐦")
    await connection.stop()
}
