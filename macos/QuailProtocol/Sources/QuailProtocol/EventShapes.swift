/// The shapes of the `event` frame bodies, mirroring src/engine/protocol/events.ts: one per engine event type, and one
/// per controller kind. The top level of each is strict. Engine-shaped payloads (a chat message, the request stats, a
/// tool result) are loose and checked only for the fields the app reads, so an engine that adds a field keeps working.

private let risks = ["safe", "network", "write", "exec"]
private let modes = ["code", "work", "chat", "ask"]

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

private let latitude: Rule = .numberIn(-90...90)
private let longitude: Rule = .numberIn(-180...180)
private let mapPoint: [Field] = [req("lat", latitude), req("lon", longitude), req("label", .plainText(max: 80))]

/// What is known about a numbered place (src/interaction/placedetails.ts PlaceDetails).
private let placeDetails: [Field] = [
    opt("kind", .plainText(max: 80, min: 1)), opt("address", .plainText(max: 120, min: 1)),
    opt("hours", .plainText(max: 255, min: 1)), opt("phone", .plainText(max: 40, min: 1)),
    opt("website", CardShapes.sourceUrl),
]

/// A route's length in metres or its time in seconds: from nothing to past any road.
private let measure: Rule = .numberIn(0...100_000_000)

/// One direction of a route (src/interaction/map.ts MapStep).
private let mapStep: [Field] = [
    req("text", .plainText(max: 120, min: 1)), req("distance", measure),
    req("turn", .oneOf(["depart", "left", "right", "straight", "uturn", "roundabout", "merge", "arrive"])),
]

/// The map a place or route result carries (src/interaction/map.ts MapDisplay). Strict all the way down, unlike the
/// rest of a tool result: at most 50 points and 500 route vertices, every coordinate in range.
private let mapFields: [Field] = [
    req("kind", .literal("map")), req("points", .arrayOf(.strict(mapPoint + [opt("details", .strict(placeDetails))]), min: 0, max: 50)),
    opt("origin", .strict(mapPoint + [req("you", .bool)])),
    opt("route", .arrayOf(.tuple([latitude, longitude]), min: 2, max: 500)),
    opt("travel", .oneOf(["car", "bike", "foot"])),
    opt("distance", measure), opt("duration", measure),
    opt("steps", .arrayOf(.strict(mapStep), min: 0, max: 25)),
    opt("profile", .arrayOf(.numberIn(-20_000...20_000), min: 2, max: 100)),
    opt("climb", measure), opt("descent", measure),
]

/// Whether an object is a map: its fields, at least one place to show, no empty details, and a route under any profile.
func isMapDisplay(_ object: [String: JSONValue]) -> Bool {
    guard matchesObject(object, mapFields, strict: true) else { return false }
    guard object["profile"] == nil || object["route"] != nil else { return false }
    let points = object["points"]?.arrayValue ?? []
    guard !points.contains(where: { $0.objectValue?["details"]?.objectValue?.isEmpty == true }) else { return false }
    return !points.isEmpty || object["origin"] != nil
}

/// The pictures a tool saved for the user (1.11): paths alone, the bytes come through image.read.
private let shownImage: Rule = .strict([
    req("path", .nonEmptyString), req("mime", .oneOf(["image/png", "image/jpeg", "image/webp", "image/gif"])),
])

private let toolResult: Rule = .loose([
    req("output", .string), opt("summary", .string), opt("map", .mapDisplay), opt("sources", CardShapes.sources),
    opt("shownImages", .array(shownImage)),
    // 1.18, 1.23 and 1.24: a forecast, prices or a company, and a display card.
    opt("weather", CardShapes.weather), opt("finance", CardShapes.finance), opt("card", CardShapes.card),
    // 1.33: the id of what the call did for the owner, such as a mail that was sent.
    opt("effect", .sequence),
])

/// What the owner reads before they say yes (src/engine/protocol/events.ts effectShownSchema). Strict, so that nothing
/// goes along that a client doesn't show.
private let effectShown: Rule = .strict([
    req("title", .string),
    req("rows", .array(.strict([req("label", .string), req("value", .string)]))),
    opt("body", .string),
    opt("files", .array(.strict([
        req("name", .string), req("path", .string), req("size", .count), req("sha256", .string), opt("start", .string),
    ]))),
])

/// A line of a question: at most `max` UTF-16 units, as the schema's own check measures it where `.max()` would not.
private func questionLine(max: Int) -> Rule {
    .refined(.nonEmptyString) { ($0.stringValue ?? "").utf16.count <= max }
}

/// A question the model put to the user (1.13). `multiple` (1.31): several of its options may be ticked.
private let question: Rule = .strict([
    req("text", questionLine(max: 300)), req("options", .arrayOf(questionLine(max: 200), min: 2, max: 6)),
    opt("multiple", .trueValue),
])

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
    // 1.19: the model is writing a call of this tool; `label` comes in a second event once its file is known.
    "tool_draft": [req("type", .literal("tool_draft")), req("name", .string), opt("label", .string)],
    // 1.30: the model has read `processed` of the prompt's `total` tokens and written nothing yet.
    "reading": [req("type", .literal("reading")), req("processed", .count), req("total", .sequence)],
    "compacting": [req("type", .literal("compacting"))],
    // `before` is how full the usable context was, as a share (0.867 is 87%; above 1 when it overflowed).
    "compacted": [req("type", .literal("compacted")), req("before", .share)],
    "escalated": [
        req("type", .literal("escalated")), req("from", .string), req("to", .string), req("reason", .string),
    ],
    // 1.28: what the turn paid for beside its replies, in US$ as far as providers said; `costUnknown` when one did not.
    "spent": [
        req("type", .literal("spent")),
        req("on", .oneOf(["subagents", "advice", "search_decision", "pictures", "memory", "summaries", "dropped"])),
        opt("costUsd", .share), opt("costUnknown", .trueValue),
    ],
    "checkpoint": [req("type", .literal("checkpoint"))],
    "tool_progress": [req("type", .literal("tool_progress")), req("id", .string), req("text", .string)],
    "plan": [req("type", .literal("plan")), req("steps", .array(planStep))],
    "mode": [req("type", .literal("mode")), req("planMode", .bool), req("auto", .bool)],
    // `tone` (1.5): "info" for a notice that only reports a step quail took on its own; "accent" (1.10) for news
    // about the conversation that is not a problem; "ok" and "error" (1.25) for what a slash command did or could not
    // do; absent, a warning. `topic` (1.14) names the icon to draw, `chip` (1.14) is a short label with `text` behind it.
    "notice": [
        req("type", .literal("notice")), req("text", .string), opt("discard", .bool),
        opt("ends", .trueValue), opt("tone", .oneOf(["info", "accent", "ok", "error"])),
        opt("topic", .oneOf(["thinking"])), opt("chip", .text(min: 1, max: 60)),
    ],
    "request": [req("type", .literal("request")), req("promptTokens", .count), req("newTokens", .count)],
]

/// The fields of each controller change, keyed by `kind`. The approval answer uses the same answer shape as a request.
let controllerFields: [String: [Field]] = [
    "turn.started": [
        req("kind", .literal("turn.started")), req("turnId", .string), req("input", .string),
        // 1.25: the slash command that started it, the ids of the images it was sent with, and how many are gone.
        opt("line", .string), opt("images", .array(Methods.sentImageId)), opt("imagesGone", .sequence),
        // 1.30: the owner typed no words of the message: a briefing, or text piped in alone.
        opt("untyped", .trueValue),
    ],
    // `turn` (1.3) is the number of the message the turn stored, among the ones the owner typed, 1 first: what
    // session.revise names. Absent when the turn stored none (a blocked message, a `!` shell run).
    "turn.ended": [
        req("kind", .literal("turn.ended")), req("turnId", .string),
        req("outcome", .oneOf(["done", "interrupted", "error"])),
        opt("turn", .sequence),
        // 1.25: the message was not sent and waits in the queue again.
        opt("queued", .trueValue),
        // 1.29: it ended for a message that was sent into it, whose turn starts next and carries the work on.
        opt("goesOn", .trueValue),
    ],
    "approval.requested": [
        req("kind", .literal("approval.requested")), req("decisionId", .string), req("tool", .string),
        req("label", .string), req("risk", .oneOf(risks)), opt("preview", .string), opt("reason", .string),
        opt("rule", .string), opt("agent", .string), opt("command", .string),
        // 1.8: a sandbox rerun's prefix, which its "always" remembers for the session.
        opt("rerunPrefix", .string),
        // 1.25: every argument of a call with no preview, one to a line, as plain text.
        opt("args", .string),
        // 1.25: the command keeps running in the background after its call.
        opt("background", .trueValue),
        // 1.33: what a call that others may see would do. A client shows all of it: a yes is a yes to this.
        opt("shown", effectShown),
        // 1.13: it is a question, answered with `pick`, or since 1.31 with `picks` when it takes several options.
        opt("question", question),
        req("choices", .array(.oneOf(["yes", "always", "project", "no", "feedback", "edit", "pick", "picks"]))),
    ],
    "approval.answered": [
        req("kind", .literal("approval.answered")), req("decisionId", .string), req("answer", Methods.answer),
    ],
    "approval.expired": [req("kind", .literal("approval.expired")), req("decisionId", .string)],
    "queue.updated": [
        req("kind", .literal("queue.updated")), req("items", .array(.string)),
        // 1.25: the name of each item, the places of those only a client sends, and how many images each has.
        opt("ids", .array(.string)), opt("forOwner", .array(.count)), opt("images", .array(.count)),
        // 1.29: the place of the one that goes into the running turn at its next step.
        opt("next", .count),
    ],
    "status.changed": [
        req("kind", .literal("status.changed")), req("mode", .oneOf(modes)), req("auto", .bool),
        req("planMode", .bool), req("model", .string),
        req("think", .anyOf([.bool, .oneOf(["low", "medium", "high"])])),
        // 1.9: the thinking levels the model takes.
        opt("thinkLevels", .array(.oneOf(["off", "low", "medium", "high"]))),
        // 1.3: how full the context is. A window or a compaction point is a whole number above zero, or left out.
        opt("contextUsed", .count), opt("contextLimit", .sequence), opt("contextCompactAt", .sequence),
        // 1.3: a command that holds the conversation (/compact) started (true) or ended (false).
        opt("busy", .bool),
        // 1.25: the line of the command that is writing the message it sends, beside a true busy.
        opt("command", .string),
        // 1.25: false beside a true busy while files go back, which Stop does not end.
        opt("canStop", .bool),
        // 1.6: the conversation's title, when it has one (a rename of the open conversation sends a new one).
        opt("title", .string),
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
    "command.output": [
        req("kind", .literal("command.output")), req("markdown", .string),
        // 1.35: the job id of the picture /image has started.
        opt("drawing", .string),
    ],
    "client.effect": [
        req("kind", .literal("client.effect")), req("effect", .oneOf(["copy", "save", "open"])), opt("text", .string),
        opt("name", .string), opt("mime", .string), opt("surface", .string), opt("arg", .string),
        // 1.25: what the client names in copy.done once its clipboard took the text.
        opt("copyId", .string),
    ],
    // 1.4: the 3D viewer's whole scene whenever it changes (null: no part, or one a deny rule keeps from clients),
    // and a request to draw it off screen and answer with viewer.snapshot under that id.
    "viewer.scene": [
        req("kind", .literal("viewer.scene")), req("scene", .anyOf([ViewerShapes.scene, .null])),
        req("meshId", .anyOf([.string, .null])),
    ],
    "viewer.snapshot.requested": [
        req("kind", .literal("viewer.snapshot.requested")), req("snapshotId", .string),
        req("numbers", ViewerShapes.numbers),
    ],
    // 1.9: the conversation's mockups without their pages, and a request to draw one version off screen and answer
    // with mockup.picture under that id.
    "mockups.changed": [req("kind", .literal("mockups.changed")), req("mockups", MockupShapes.summary)],
    "mockup.picture.requested": [
        req("kind", .literal("mockup.picture.requested")), req("pictureId", .string), req("set", .string),
        req("letter", MockupShapes.letter),
    ],
]

/// Whether an object is one of the fourteen engine events, with exactly the fields its type allows.
func isAgentEvent(_ object: [String: JSONValue]) -> Bool {
    guard let type = object["type"]?.stringValue, let fields = agentEventFields[type] else { return false }
    return matchesObject(object, fields, strict: true)
}

/// Whether an object is one of the controller changes, with exactly the fields its kind allows.
func isControllerEvent(_ object: [String: JSONValue]) -> Bool {
    guard let kind = object["kind"]?.stringValue, let fields = controllerFields[kind] else { return false }
    return matchesObject(object, fields, strict: true)
}
