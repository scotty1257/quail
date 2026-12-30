/// One decoded line of the stdio protocol, in either direction. Mirrors the `Frame` union in
/// src/engine/protocol/frames.ts; a field here is a field the TypeScript schema accepts.
public enum Frame: Equatable, Sendable {
    case hello(major: Int, minor: Int, clientName: String, clientVersion: String, requires: [String])
    case request(requestId: String, method: String, params: [String: JSONValue])
    case ready(major: Int, minor: Int, engineVersion: String, capabilities: [String], maxFrameBytes: Int)
    case reject(message: String)
    /// A reply carries `result` when `ok` is true and `error` when it is false.
    case reply(requestId: String, ok: Bool, result: [String: JSONValue]?, error: ReplyError?)
    case event(sessionId: String, seq: Int, turnId: String?, body: EventBody)
    /// How the assistant that works by itself stands (1.33). The hub sends it to its clients; the helper never does.
    case assistant(rev: Int, state: String, waiting: Int, held: Int, recording: [String])
    /// Hub only (1.34): the pictures being drawn on this Mac, for the desktop app's own windows.
    case pictures(jobs: [JSONValue])
    /// Hub only (1.19): whether a conversation runs, waits for its owner, or has a reply no page has shown (1.30).
    case live(sessionId: String, running: Bool, waiting: Bool, unseen: Bool)
    /// Hub only (1.25): the saved conversations changed; `deleted` holds the ids of those that are gone.
    case saved(deleted: [String])
    case log(level: String, text: String)
}

/// The error of a failed reply: a code from `ProtocolErrorCode` and the sentence the app shows.
public struct ReplyError: Equatable, Sendable {
    public let code: ProtocolErrorCode
    public let message: String

    public init(code: ProtocolErrorCode, message: String) {
        self.code = code
        self.message = message
    }
}

/// The body of an `event` frame: exactly one of an engine event or a session-level change. `fields` is the whole body
/// object, discriminator included, so typed models added later can read any field the schema allows.
public enum EventBody: Equatable, Sendable {
    /// An AgentEvent; `type` is one of the fourteen engine event types.
    case event(type: String, fields: [String: JSONValue])
    /// A controller change; `kind` is one of the nine session-level kinds (turn, approval, queue, status, session).
    case controller(kind: String, fields: [String: JSONValue])
}
