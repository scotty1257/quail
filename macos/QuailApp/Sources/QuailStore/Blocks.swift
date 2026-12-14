import QuailProtocol

/// The state of a tool call: still running, finished, or finished with an error.
public enum ToolState: String, Equatable, Sendable {
    case running
    case done
    case error
}

/// The state of a context compaction: under way, or finished and showing how full the context was.
public enum CompactionState: String, Equatable, Sendable {
    case running
    case done
}

/// One row of the transcript, with the fields its kind carries. Mirrors the `Block` union in src/interaction/blocks.ts.
public enum BlockKind: Equatable, Sendable {
    case user(text: String)
    case assistant(text: String, streaming: Bool, toolCalls: [String])
    case thinking(text: String, streaming: Bool)
    case tool(
        callId: String, name: String, label: String, risk: Risk?, state: ToolState, progress: String?, ms: Double?,
        summary: String?)
    case plan(steps: [PlanStepModel])
    case notice(text: String, ends: Bool)
    /// `before` is the share of the usable context in use when the summary started (0.867 is 87%), not a count.
    case compaction(state: CompactionState, before: Double?)
    case escalation(from: String, to: String, reason: String)
    case approval(
        decisionId: String, tool: String, label: String, risk: Risk, preview: String?, choices: [String],
        answer: String?)
}

/// One transcript row. `id` is "\(turnId):\(seq)" for the frame that created the block, so it stays the same while the
/// block changes as the turn streams.
public struct Block: Equatable, Sendable, Identifiable {
    public let id: String
    public let turnId: String
    public var kind: BlockKind

    public init(id: String, turnId: String, kind: BlockKind) {
        self.id = id
        self.turnId = turnId
        self.kind = kind
    }
}

/// The mode the session reported last, as the status line shows it.
public struct ModeState: Equatable, Sendable {
    public var planMode: Bool
    public var auto: Bool

    public init(planMode: Bool, auto: Bool) {
        self.planMode = planMode
        self.auto = auto
    }
}

/// The whole transcript as the reducer folds it. Each frame produces a new value; the input is never changed.
public struct TranscriptState: Equatable, Sendable {
    public var blocks: [Block]
    /// The turn the newest frames belong to; nil before the first turn starts.
    public var turnId: String?
    /// The seq of the last frame applied.
    public var lastSeq: Int
    /// A frame was skipped, so some blocks may be missing; the frames after it still applied.
    public var gapDetected: Bool
    public var mode: ModeState?
    public var outcome: TurnOutcome?
    /// How many user messages had harness context hidden from their text.
    public var hiddenDropped: Int

    /// The starting point for `replay`: no blocks, no turn, nothing seen.
    public static let empty = TranscriptState(
        blocks: [], turnId: nil, lastSeq: 0, gapDetected: false, mode: nil, outcome: nil, hiddenDropped: 0)

    init(
        blocks: [Block], turnId: String?, lastSeq: Int, gapDetected: Bool, mode: ModeState?, outcome: TurnOutcome?,
        hiddenDropped: Int
    ) {
        self.blocks = blocks
        self.turnId = turnId
        self.lastSeq = lastSeq
        self.gapDetected = gapDetected
        self.mode = mode
        self.outcome = outcome
        self.hiddenDropped = hiddenDropped
    }

    /// The same JSON the TS golden files hold (keys as in TS, nil optionals omitted), for the golden tests. The three
    /// nullable top-level fields are written as null, as JSON.stringify writes a null.
    public func json() -> JSONValue {
        var members: [String: JSONValue] = [
            "blocks": .array(blocks.map { $0.json() }),
            "gapDetected": .bool(gapDetected),
            "hiddenDropped": .number(Double(hiddenDropped)),
            "lastSeq": .number(Double(lastSeq)),
            "mode": .null,
            "outcome": .null,
            "turnId": .null,
        ]
        if let mode {
            members["mode"] = .object(["auto": .bool(mode.auto), "planMode": .bool(mode.planMode)])
        }
        if let outcome {
            members["outcome"] = .string(outcome.rawValue)
        }
        if let turnId {
            members["turnId"] = .string(turnId)
        }
        return .object(members)
    }
}

extension Block {
    /// The block as the TS golden holds it. An optional field that is nil is left out, as JSON.stringify leaves out
    /// an undefined property.
    func json() -> JSONValue {
        var members: [String: JSONValue] = ["id": .string(id), "turnId": .string(turnId)]
        switch kind {
        case .user(let text):
            members["kind"] = .string("user")
            members["text"] = .string(text)
        case .assistant(let text, let streaming, let toolCalls):
            members["kind"] = .string("assistant")
            members["text"] = .string(text)
            members["streaming"] = .bool(streaming)
            members["toolCalls"] = .array(toolCalls.map { .string($0) })
        case .thinking(let text, let streaming):
            members["kind"] = .string("thinking")
            members["text"] = .string(text)
            members["streaming"] = .bool(streaming)
        case .tool(let callId, let name, let label, let risk, let state, let progress, let ms, let summary):
            members["kind"] = .string("tool")
            members["callId"] = .string(callId)
            members["name"] = .string(name)
            members["label"] = .string(label)
            members["state"] = .string(state.rawValue)
            setIfPresent(&members, "risk", risk.map { .string($0.rawValue) })
            setIfPresent(&members, "progress", progress.map { .string($0) })
            setIfPresent(&members, "ms", ms.map { .number($0) })
            setIfPresent(&members, "summary", summary.map { .string($0) })
        case .plan(let steps):
            members["kind"] = .string("plan")
            members["steps"] = .array(
                steps.map { .object(["status": .string($0.status.rawValue), "text": .string($0.text)]) })
        case .notice(let text, let ends):
            members["kind"] = .string("notice")
            members["text"] = .string(text)
            members["ends"] = .bool(ends)
        case .compaction(let state, let before):
            members["kind"] = .string("compaction")
            members["state"] = .string(state.rawValue)
            setIfPresent(&members, "before", before.map { .number($0) })
        case .escalation(let from, let to, let reason):
            members["kind"] = .string("escalation")
            members["from"] = .string(from)
            members["to"] = .string(to)
            members["reason"] = .string(reason)
        case .approval(let decisionId, let tool, let label, let risk, let preview, let choices, let answer):
            members["kind"] = .string("approval")
            members["decisionId"] = .string(decisionId)
            members["tool"] = .string(tool)
            members["label"] = .string(label)
            members["risk"] = .string(risk.rawValue)
            setIfPresent(&members, "preview", preview.map { .string($0) })
            members["choices"] = .array(choices.map { .string($0) })
            setIfPresent(&members, "answer", answer.map { .string($0) })
        }
        return .object(members)
    }
}

private func setIfPresent(_ members: inout [String: JSONValue], _ key: String, _ value: JSONValue?) {
    if let value { members[key] = value }
}
