import Foundation
import QuailProtocol
import Testing
@testable import QuailStore

/// The shared fixtures live in the repository, so the Swift reducer and the TypeScript one read the same bytes. This
/// file is macos/QuailApp/Tests/QuailStoreTests/QuailStoreTests.swift; five levels up is the repository root.
private let fixtureRoot: URL = {
    var url = URL(fileURLWithPath: #filePath)
    for _ in 0..<5 { url.deleteLastPathComponent() }
    return url.appendingPathComponent("test/fixtures/desktop/v1")
}()

private struct MalformedLine: Error {
    let line: String
}

private func fixtureText(_ relativePath: String) throws -> String {
    try String(contentsOf: fixtureRoot.appendingPathComponent(relativePath), encoding: .utf8)
}

private func streamNames() throws -> [String] {
    try FileManager.default.contentsOfDirectory(atPath: fixtureRoot.appendingPathComponent("streams").path)
        .filter { $0.hasSuffix(".jsonl") }
        .map { String($0.dropLast(".jsonl".count)) }
        .sorted()
}

/// One stream line as the decoder builds it: the whole `event` or `controller` object is the body's fields.
private func frame(_ line: String) throws -> (seq: Int, body: EventBody) {
    guard let object = JSONValue.parse(line)?.asObject, let seq = object["seq"]?.asNumber else {
        throw MalformedLine(line: line)
    }
    if let fields = object["event"]?.asObject, let type = fields["type"]?.asString {
        return (Int(seq), .event(type: type, fields: fields))
    }
    if let fields = object["controller"]?.asObject, let kind = fields["kind"]?.asString {
        return (Int(seq), .controller(kind: kind, fields: fields))
    }
    throw MalformedLine(line: line)
}

private func frames(in stream: String) throws -> [(seq: Int, body: EventBody)] {
    try fixtureText("streams/\(stream).jsonl")
        .components(separatedBy: "\n")
        .filter { !$0.isEmpty }
        .map(frame)
}

private func replayStream(_ stream: String) throws -> TranscriptState {
    replay(try frames(in: stream))
}

private func userFrame(seq: Int, input: String) -> (seq: Int, body: EventBody) {
    (seq, .controller(kind: "turn.started", fields: ["kind": .string("turn.started"), "turnId": .string("t1"), "input": .string(input)]))
}

private func compacting(seq: Int) -> (seq: Int, body: EventBody) {
    (seq, .event(type: "compacting", fields: ["type": .string("compacting")]))
}

private func compacted(seq: Int, before: Double) -> (seq: Int, body: EventBody) {
    (seq, .event(type: "compacted", fields: ["type": .string("compacted"), "before": .number(before)]))
}

struct GoldenTranscriptTests {
    @Test func everyStreamFoldsToItsGoldenTranscript() throws {
        let names = try streamNames()
        #expect(names.count == 10)
        for name in names {
            let actual = try replayStream(name).json()
            let golden = try #require(JSONValue.parse(try fixtureText("transcripts/\(name).json")))
            #expect(actual == golden, "\(name)\nactual:   \(actual.serialized())\nexpected: \(golden.serialized())")
        }
    }
}

struct ReducerRuleTests {
    @Test func aDuplicateFrameIsIgnored() throws {
        let stream = try frames(in: "text-commit")
        let once = replay(stream)
        let last = try #require(stream.last)
        #expect(reduce(once, seq: last.seq, body: last.body) == once)
        #expect(replay(stream + [last]) == once)
    }

    @Test func aSkippedFrameIsAGapButTheFramesAfterItStillApply() throws {
        let stream = try frames(in: "text-commit")
        #expect(replay(stream).gapDetected == false)
        let gapped = replay(stream.filter { $0.seq != 3 })
        #expect(gapped.gapDetected == true)
        #expect(gapped.lastSeq == stream.last?.seq)
    }

    @Test func aCompactionKeepsTheShareTheEngineSent() {
        let state = replay([userFrame(seq: 1, input: "Keep going."), compacting(seq: 2), compacted(seq: 3, before: 0.867)])
        #expect(state.blocks.last?.kind == .compaction(state: .done, before: 0.867))
    }

    @Test func aCompactionStillRunningAtTheNextRequestIsDropped() {
        let running = replay([userFrame(seq: 1, input: "Keep going."), compacting(seq: 2)])
        #expect(running.blocks.last?.kind == .compaction(state: .running, before: nil))
        let moved = reduce(running, seq: 3, body: .event(type: "request", fields: [
            "type": .string("request"), "promptTokens": .number(900), "newTokens": .number(900),
        ]))
        #expect(moved.blocks.map(\.kind) == [.user(text: "Keep going.")])
    }

    @Test func aCompactionStillRunningWhenTheTurnEndsIsDropped() {
        let state = replay([
            userFrame(seq: 1, input: "Keep going."), compacting(seq: 2),
            (3, .controller(kind: "turn.ended", fields: [
                "kind": .string("turn.ended"), "turnId": .string("t1"), "outcome": .string("interrupted"),
            ])),
        ])
        #expect(state.blocks.map(\.kind) == [.user(text: "Keep going.")])
        #expect(state.outcome == .interrupted)
    }

    @Test func aFinishedCompactionStaysThroughTheNextRequestAndTheEndOfTheTurn() {
        let state = replay([
            userFrame(seq: 1, input: "Keep going."), compacting(seq: 2), compacted(seq: 3, before: 0.867),
            (4, .event(type: "request", fields: [
                "type": .string("request"), "promptTokens": .number(900), "newTokens": .number(900),
            ])),
            (5, .controller(kind: "turn.ended", fields: [
                "kind": .string("turn.ended"), "turnId": .string("t1"), "outcome": .string("done"),
            ])),
        ])
        #expect(state.blocks.last?.kind == .compaction(state: .done, before: 0.867))
    }

    @Test func aContextBlockIsHiddenFromTheUserTextAndCounted() {
        let state = replay([userFrame(seq: 1, input: "<context>\nnow: x\n</context>\n\nhello")])
        #expect(state.blocks.first?.kind == .user(text: "hello"))
        #expect(state.hiddenDropped == 1)
    }

    @Test func anApprovalAnsweredWithFeedbackRecordsFeedback() {
        let state = replay([
            userFrame(seq: 1, input: "edit it"),
            (2, .controller(kind: "approval.requested", fields: [
                "kind": .string("approval.requested"), "decisionId": .string("d1"), "tool": .string("edit_file"),
                "label": .string("src/parser.ts"), "risk": .string("write"), "choices": .array([.string("yes")]),
            ])),
            (3, .controller(kind: "approval.answered", fields: [
                "kind": .string("approval.answered"), "decisionId": .string("d1"),
                "answer": .object(["feedback": .string("x")]),
            ])),
        ])
        let approval = state.blocks.first { $0.kind.isApproval }
        #expect(approval?.kind.answer == "feedback")
    }
}

struct StripContextTests {
    // Code mode sends the project's files and map at the start of a conversation's first message, and later the files
    // changed since: replayed, the owner's message must show only what they typed, as the terminal does.
    @Test func theProjectFilesBlockIsNotShownAsTheOwnersWords() {
        let first = "<project_files>\n## Environment\n- Working directory: /p\n\n## Files\na.js\n</project_files>\n\n"
            + "<git_status>\nbranch: main\nworking tree clean\n</git_status>\n\nfix the bug"
        #expect(stripContext(first) == "fix the bug")
        let later = "<project_files>\nFiles changed this session:\n+ src/new.js\n</project_files>\n\nand the test"
        #expect(stripContext(later) == "and the test")
    }
}

/// The protocol's own accessors are internal, so the tests read the public cases directly.
private extension JSONValue {
    var asObject: [String: JSONValue]? {
        if case .object(let members) = self { return members }
        return nil
    }

    var asString: String? {
        if case .string(let text) = self { return text }
        return nil
    }

    var asNumber: Double? {
        if case .number(let number) = self { return number }
        return nil
    }
}

private extension BlockKind {
    var isApproval: Bool {
        if case .approval = self { return true }
        return false
    }

    var answer: String? {
        if case .approval(_, _, _, _, _, _, let answer) = self { return answer }
        return nil
    }
}
