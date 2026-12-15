import Testing
@testable import QuailProtocol

/// The encoder's promise: every line it returns is one the helper's decoder accepts, with the params the app meant.
/// Each request is decoded back with FrameDecoder, so a regression in either side shows up here.
private let longText = String(repeating: "a", count: 1_100_000)

/// The `edit` answer: a command with the user's changes, carrying every JSON kind the protocol can hold.
private let editAnswer: JSONValue = .object([
    "edit": .object([
        "command": .string("ls"),
        "n": .number(2),
        "ok": .bool(true),
        "nested": .object(["a": .array([.number(1), .number(2.5), .null])]),
    ])
])

struct FrameEncoderTests {
    @Test func helloRoundTrips() throws {
        let line = FrameEncoder.hello(clientName: "Quail.app", clientVersion: "0.1.0")
        let frame = try FrameDecoder.decode(line).get()
        #expect(frame == .hello(major: 1, minor: 4, clientName: "Quail.app", clientVersion: "0.1.0", requires: []))
    }

    /// Every method's example params go out and come back equal: integers stay integers, booleans stay booleans,
    /// 2.5 stays 2.5, null stays null, and the Unicode, slash and newline inside the text survive.
    @Test(arguments: [
        ("session.open", ["cwd": JSONValue.string("/tmp/x"), "mode": .string("code")]),
        ("session.snapshot", ["sessionId": .string("s1")]),
        ("session.close", ["sessionId": .string("s1")]),
        ("session.share", ["sessionId": .string("s1"), "format": .string("html")]),
        ("session.revise", ["sessionId": .string("s1"), "action": .string("retry")]),
        (
            "session.revise",
            ["sessionId": .string("s1"), "action": .string("edit"), "turn": .number(2), "text": .string("again é")]
        ),
        ("turn.interrupt", ["sessionId": .string("s1")]),
        ("session.setAuto", ["sessionId": .string("s1"), "auto": .bool(false)]),
        ("queue.recall", ["sessionId": .string("s1")]),
        ("turn.submit", ["sessionId": .string("s1"), "text": .string("hi \"there\"\nnext line é 🐦 a/b")]),
        ("decision.answer", ["sessionId": .string("s1"), "decisionId": .string("d1"), "answer": .string("yes")]),
        ("decision.answer", ["sessionId": .string("s1"), "decisionId": .string("d1"), "answer": editAnswer]),
        ("command.list", [:]),
        ("command.invoke", ["sessionId": .string("s1"), "line": .string("/help")]),
        ("session.attach", ["sessionId": .string("s1"), "afterSeq": .number(41)]),
        (
            "session.attach",
            ["sessionId": .string("s1"), "afterSeq": .number(41), "generation": .string("g1")]
        ),
        ("session.live", [:]),
        ("prompt.answer", ["sessionId": .string("s1"), "promptId": .string("p1"), "value": .null]),
        ("turn.submit", ["sessionId": .string("s1"), "text": .string("later"), "queue": .bool(true)]),
        ("sessions.inspect", ["sessionId": .string("s1")]),
        ("sessions.delete", ["sessionIds": .array([.string("s1")])]),
        ("config.set", ["key": .string("maxSteps"), "value": .number(40)]),
        ("memory.undo", [:]),
    ] as [(String, [String: JSONValue])])
    func everyMethodRoundTripsItsParams(method: String, params: [String: JSONValue]) throws {
        let line = try FrameEncoder.request(requestId: "r1", method: method, params: params).get()
        let frame = try FrameDecoder.decode(line).get()
        #expect(frame == .request(requestId: "r1", method: method, params: params))
    }

    @Test func anEncodedLineHasNoRawNewline() throws {
        let params: [String: JSONValue] = ["sessionId": .string("s1"), "text": .string("one\ntwo\r\nthree")]
        let line = try FrameEncoder.request(requestId: "r1", method: "turn.submit", params: params).get()
        #expect(!line.contains("\n"))
        #expect(!line.contains("\r"))
    }

    @Test(arguments: [
        ("session.open", ["cwd": JSONValue.string("relative/path")]),
        ("turn.submit", ["sessionId": .string("s1")]),
        ("bogus", [:]),
    ] as [(String, [String: JSONValue])])
    func badParamsAreInvalid(method: String, params: [String: JSONValue]) {
        guard case .failure(let error) = FrameEncoder.request(requestId: "r1", method: method, params: params) else {
            Issue.record("expected a failure for \(method)")
            return
        }
        #expect(error.code == .invalid)
    }

    @Test func anEmptyRequestIdIsInvalid() {
        guard case .failure(let error) = FrameEncoder.request(requestId: "", method: "command.list", params: [:]) else {
            Issue.record("expected a failure for an empty requestId")
            return
        }
        #expect(error.code == .invalid)
    }

    /// A frame over 1 MiB is refused by the helper, so the encoder refuses it before the app sends it.
    @Test func anOversizedFrameIsTooLarge() {
        let params: [String: JSONValue] = ["sessionId": .string("s1"), "text": .string(longText)]
        guard case .failure(let error) = FrameEncoder.request(requestId: "r1", method: "turn.submit", params: params) else {
            Issue.record("expected a failure for an oversized frame")
            return
        }
        #expect(error.code == .tooLarge)
    }

    @Test func serializedSortsKeysAndWritesCompactJSON() {
        let value = JSONValue.object(["b": .number(1), "a": .bool(false)])
        #expect(value.serialized() == #"{"a":false,"b":1}"#)
    }

    /// A non-finite number can't come from parsing, but a caller can build one; it must become null, never a trap.
    @Test func serializedMapsNaNToNull() {
        #expect(JSONValue.number(.nan).serialized() == "null")
    }
}
