/// The shapes of the `event` frame bodies, mirroring src/desktop/protocol/events.ts: one per engine event type, and one
/// per controller kind. The top level of each is strict. Engine-shaped payloads (a chat message, the request stats, a
/// tool result) are loose and checked only for the fields the app reads, so an engine that adds a field keeps working.

private let risks = ["safe", "network", "write", "exec"]
private let modes = ["code", "chat", "ask"]

private let message: Rule = .loose([req("role", .string), req("content", .string)])

private let requestMetrics: Rule = .loose([
    req("backend", .string), req("promptTokens", .count), req("cachedTokens", .count),
    req("cachedEstimated", .bool), req("evaluatedTokens", .count), req("prefillMs", .number),
    req("decodeTokens", .count), req("decodeMs", .number), req("reasoningTokens", .count),
    req("loadMs", .number), req("reloaded", .bool), req("wallMs", .number), req("ttftMs", .number),
])

private let stats: Rule = .loose([
    req("promptTokens", .count), req("evalTokens", .count), req("tokensPerSec", .number),
    req("seconds", .number), req("metrics", requestMetrics), req("recoveredCalls", .count),
])

private let toolResult: Rule = .loose([req("output", .string), opt("summary", .string)])

private let planStep: Rule = .strict([req("text", .string), req("status", .oneOf(["pending", "in_progress", "done"]))])

/// The fields of each engine event, keyed by `type`. Each list includes the `type` literal itself.
let agentEventFields: [String: [Field]] = [
    "thinking": [req("type", .literal("thinking")), req("text", .string)],
    "text": [req("type", .literal("text")), req("text", .string)],
    "assistant": [req("type", .literal("assistant")), req("message", message), req("stats", stats)],
    "tool_start": [
        req("type", .literal("tool_start")), req("id", .string), req("name", .string), req("label", .string),
        opt("risk", .oneOf(risks)),
    ],
    "tool_end": [
        req("type", .literal("tool_end")), req("id", .string), req("name", .string), req("label", .string),
        req("result", toolResult), req("ms", .number), opt("risk", .oneOf(risks)),
    ],
    "compacting": [req("type", .literal("compacting"))],
    // `before` is how full the usable context was, as a share (0.867 is 87%; above 1 when it overflowed).
    "compacted": [req("type", .literal("compacted")), req("before", .share)],
    "escalated": [
        req("type", .literal("escalated")), req("from", .string), req("to", .string), req("reason", .string),
    ],
    "checkpoint": [req("type", .literal("checkpoint"))],
    "tool_progress": [req("type", .literal("tool_progress")), req("id", .string), req("text", .string)],
    "plan": [req("type", .literal("plan")), req("steps", .array(planStep))],
    "mode": [req("type", .literal("mode")), req("planMode", .bool), req("auto", .bool)],
    "notice": [
        req("type", .literal("notice")), req("text", .string), opt("discard", .bool),
        opt("ends", .trueValue),
    ],
    "request": [req("type", .literal("request")), req("promptTokens", .count), req("newTokens", .count)],
]

/// The fields of each controller change, keyed by `kind`. The approval answer uses the same answer shape as a request.
let controllerFields: [String: [Field]] = [
    "turn.started": [req("kind", .literal("turn.started")), req("turnId", .string), req("input", .string)],
    "turn.ended": [
        req("kind", .literal("turn.ended")), req("turnId", .string),
        req("outcome", .oneOf(["done", "interrupted", "error"])),
    ],
    "approval.requested": [
        req("kind", .literal("approval.requested")), req("decisionId", .string), req("tool", .string),
        req("label", .string), req("risk", .oneOf(risks)), opt("preview", .string), opt("reason", .string),
        opt("rule", .string), opt("agent", .string), opt("command", .string),
        req("choices", .array(.oneOf(["yes", "always", "project", "no", "feedback", "edit"]))),
    ],
    "approval.answered": [
        req("kind", .literal("approval.answered")), req("decisionId", .string), req("answer", Methods.answer),
    ],
    "approval.expired": [req("kind", .literal("approval.expired")), req("decisionId", .string)],
    "queue.updated": [req("kind", .literal("queue.updated")), req("items", .array(.string))],
    "status.changed": [
        req("kind", .literal("status.changed")), req("mode", .oneOf(modes)), req("auto", .bool),
        req("planMode", .bool), req("model", .string),
        req("think", .anyOf([.bool, .oneOf(["low", "medium", "high"])])),
        // 1.3: how full the context is. A window or a compaction point is a whole number above zero, or left out.
        opt("contextUsed", .count), opt("contextLimit", .sequence), opt("contextCompactAt", .sequence),
    ],
    "session.saved": [req("kind", .literal("session.saved")), req("sessionId", .string)],
    "session.closed": [
        req("kind", .literal("session.closed")), req("sessionId", .string), req("outcome", .string),
    ],
    // 1.1: slash commands that ask, show, or need the client to act.
    "prompt.requested": [
        req("kind", .literal("prompt.requested")), req("promptId", .string), req("type", .oneOf(["pick", "confirm"])),
        req("title", .string), opt("body", .string), opt("patch", .string),
        req("items", .array(.strict([req("label", .string), req("value", .string), opt("hint", .string)]))),
    ],
    "prompt.closed": [req("kind", .literal("prompt.closed")), req("promptId", .string)],
    "transcript.reset": [req("kind", .literal("transcript.reset"))],
    "command.output": [req("kind", .literal("command.output")), req("markdown", .string)],
    "client.effect": [
        req("kind", .literal("client.effect")), req("effect", .oneOf(["copy", "save", "open"])), opt("text", .string),
        opt("name", .string), opt("mime", .string), opt("surface", .string), opt("arg", .string),
    ],
]

/// Whether an object is one of the fourteen engine events, with exactly the fields its type allows.
func isAgentEvent(_ object: [String: JSONValue]) -> Bool {
    guard let type = object["type"]?.stringValue, let fields = agentEventFields[type] else { return false }
    return matchesObject(object, fields, strict: true)
}

/// Whether an object is one of the fourteen controller changes, with exactly the fields its kind allows.
func isControllerEvent(_ object: [String: JSONValue]) -> Bool {
    guard let kind = object["kind"]?.stringValue, let fields = controllerFields[kind] else { return false }
    return matchesObject(object, fields, strict: true)
}
