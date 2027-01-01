/// Decodes one line of the stdio protocol exactly as the helper's `decodeFrame` does (src/engine/protocol/frames.ts).
/// The checks run in the same order and give the same codes, so a line the helper refuses is refused here too.
public enum FrameDecoder {
    /// Never throws and never traps: the app calls this on bytes from a child process, and a malformed line is an
    /// answer, not a crash. A hello from another major, or one that needs a capability this app lacks, is
    /// `incompatible` even though its shape is fine, so the user is told to update rather than to fix a bug.
    public static func decode(_ line: String) -> Result<Frame, DecodeError> {
        if line.utf8.count > ProtocolVersion.maxFrameBytes {
            return refuse(.tooLarge, "A frame may be at most \(ProtocolVersion.maxFrameBytes) bytes.")
        }
        guard let json = JSONValue.parse(line) else {
            return refuse(.invalid, "The frame is not valid JSON.")
        }
        guard let object = json.objectValue, let kind = object["kind"]?.stringValue else {
            return refuse(.invalid, #"Every frame is a JSON object with a "kind"."#)
        }
        switch kind {
        case "hello": return hello(object)
        case "request": return request(object)
        case "ready": return ready(object)
        case "reject": return reject(object)
        case "reply": return reply(object)
        case "event": return event(object)
        case "live": return live(object)
        case "saved": return saved(object)
        case "assistant": return assistant(object)
        case "pictures": return pictures(object)
        case "log": return log(object)
        default: return refuse(.invalid, "Unknown frame kind \"\(kind)\".")
        }
    }

    // MARK: Frame shapes. Each list mirrors one zod schema; `extensions` is the optional object every frame may carry.

    private static let extensions = opt("extensions", .record)
    private static func kindIs(_ name: String) -> Field {
        req("kind", .literal(name))
    }

    private static let helloFields: [Field] = [
        kindIs("hello"),
        req("protocol", .strict([req("major", .count), req("minor", .count)])),
        req("client", .strict([req("name", .string), req("version", .string)])),
        req("requires", .array(.string)),
        extensions,
    ]

    private static let readyFields: [Field] = [
        kindIs("ready"),
        req("protocol", .strict([req("major", .count), req("minor", .count)])),
        // 1.25, hub: `instance` is this start of the engine's own id.
        req("engine", .strict([req("version", .string), opt("instance", .nonEmptyString)])),
        req("capabilities", .array(.string)),
        req("limits", .strict([req("maxFrameBytes", .count)])),
        extensions,
    ]

    private static let rejectFields: [Field] = [
        kindIs("reject"),
        req("error", .strict([req("code", .literal("incompatible")), req("message", .string)])),
        extensions,
    ]

    private static let replyErrorRule: Rule = .strict([
        req("code", .oneOf(ProtocolErrorCode.allCases.map(\.rawValue))),
        req("message", .string),
    ])

    private static let eventFields: [Field] = [
        kindIs("event"),
        req("sessionId", .nonEmptyString),
        req("seq", .sequence),
        opt("turnId", .string),
        // 1.3: when the frame's body happened, in milliseconds since 1970. Checked here; the app does not read it yet.
        opt("at", .count),
        opt("event", .agentEvent),
        opt("controller", .controllerEvent),
        extensions,
    ]

    private static let assistantFields: [Field] = [
        kindIs("assistant"),
        req("rev", .count),
        req("state", .oneOf(["off", "starting", "working", "paused", "elsewhere"])),
        req("waiting", .count),
        req("held", .count),
        // 1.40: what quail said and the owner has not answered. Checked here; the app does not read it yet.
        opt("told", .count),
        req("recording", .array(.oneOf(["screen", "demonstration", "call", "live"]))),
        extensions,
    ]

    // 1.19, hub: a conversation runs, or waits for its owner. 1.30: `unseen` when it has a reply no page has shown.
    private static let liveFields: [Field] = [
        kindIs("live"),
        req("sessionId", .nonEmptyString),
        req("running", .bool),
        req("waiting", .bool),
        opt("unseen", .trueValue),
        extensions,
    ]

    // 1.25, hub: the saved conversations changed; `deleted` are those that are gone for good.
    private static let savedFields: [Field] = [
        kindIs("saved"),
        req("deleted", .array(.nonEmptyString)),
        extensions,
    ]

    // 1.35, hub: the pictures being drawn. `promptCut` when the words were longer than a frame has room for.
    private static let pictureFields: [Field] = [
        req("id", Methods.pictureId), req("prompt", .string), opt("promptCut", .trueValue),
        req("shape", Methods.pictureShape), req("quality", Methods.pictureQuality),
        req("width", .count), req("height", .count), req("seed", .count), req("at", .count), req("ms", .count),
        opt("from", Methods.pictureId), opt("hasSource", .trueValue),
    ]
    private static let pictureProgressFields: [Field] = [
        req("stage", .oneOf(["starting", "reading", "drawing", "finishing"])),
        opt("step", .count), opt("steps", .count), opt("secondsLeft", .count), opt("preview", .string),
    ]
    private static let pictureJobFields: [Field] = [
        req("id", .nonEmptyString), req("prompt", .string), opt("promptCut", .trueValue),
        req("shape", Methods.pictureShape), req("quality", Methods.pictureQuality), opt("isEdit", .trueValue),
        req("state", .oneOf(["waiting", "drawing", "done", "failed", "stopped"])),
        opt("progress", .strict(pictureProgressFields)), opt("error", .string), opt("picture", .strict(pictureFields)),
    ]
    private static let picturesFields: [Field] = [
        kindIs("pictures"),
        req("jobs", .array(.strict(pictureJobFields))),
        extensions,
    ]

    private static let logFields: [Field] = [
        kindIs("log"),
        req("level", .oneOf(["debug", "info", "warn", "error"])),
        req("text", .string),
        extensions,
    ]

    // MARK: Decoders, one per kind.

    private static func hello(_ object: [String: JSONValue]) -> Result<Frame, DecodeError> {
        guard matchesObject(object, helloFields, strict: true) else { return mismatch }
        let version = object.object("protocol")
        let major = version.whole("major")
        if major != ProtocolVersion.major {
            return refuse(
                .incompatible,
                "This app speaks desktop protocol \(major); the bundled engine speaks \(ProtocolVersion.major). "
                    + "Reinstall Quail.app so they match."
            )
        }
        let requires = object.texts("requires")
        if let missing = requires.first(where: { !ProtocolVersion.capabilities.contains($0) }) {
            return refuse(
                .incompatible,
                "The app needs the engine capability \"\(missing)\", which this engine lacks. "
                    + "Update Quail so the app and the engine match."
            )
        }
        let client = object.object("client")
        return .success(
            .hello(
                major: major,
                minor: version.whole("minor"),
                clientName: client.text("name"),
                clientVersion: client.text("version"),
                requires: requires
            )
        )
    }

    private static func request(_ object: [String: JSONValue]) -> Result<Frame, DecodeError> {
        let envelope: [Field] = [
            kindIs("request"),
            req("requestId", .requestId),
            req("method", .oneOf(Array(Methods.paramFields.keys))),
            req("params", .record),
            extensions,
        ]
        guard matchesObject(object, envelope, strict: true) else { return mismatch }
        let method = object.text("method")
        let params = object.object("params")
        guard let paramFields = Methods.paramFields[method], matchesObject(params, paramFields, strict: true) else {
            return mismatch
        }
        // An image is named by its path or by the id it was sent under, never both: zod's union of the two.
        if method == "image.read", (params["path"] != nil) == (params["sent"] != nil) { return mismatch }
        // A holding has so many units, or follows a fund (1.37).
        if method == "money.holding.save", (params["units"] != nil) == (params["fund"] != nil) { return mismatch }
        if !isOneOfTwo(method, params) { return mismatch }
        return .success(.request(requestId: object.text("requestId"), method: method, params: params))
    }

    /// The two requests about what quail says by itself (1.40) that zod reads as a union: a wish has only its words, or
    /// `ok` and what was understood; a word about how loud something is names a nudge, or an address not to be read.
    private static func isOneOfTwo(_ method: String, _ params: [String: JSONValue]) -> Bool {
        let has = { (names: [String]) in names.allSatisfy { params[$0] != nil } }
        switch method {
        case "assistant.want.add":
            return Set(params.keys) == ["words"] || has(["ok", "when"])
        case "assistant.tone.set":
            if params.text("say") == "unread" { return Set(params.keys) == ["address", "say"] }
            return has(["nudge", "for"]) && params["address"] == nil
        default:
            return true
        }
    }

    private static func ready(_ object: [String: JSONValue]) -> Result<Frame, DecodeError> {
        guard matchesObject(object, readyFields, strict: true) else { return mismatch }
        let version = object.object("protocol")
        return .success(
            .ready(
                major: version.whole("major"),
                minor: version.whole("minor"),
                engineVersion: object.object("engine").text("version"),
                capabilities: object.texts("capabilities"),
                maxFrameBytes: object.object("limits").whole("maxFrameBytes")
            )
        )
    }

    private static func reject(_ object: [String: JSONValue]) -> Result<Frame, DecodeError> {
        guard matchesObject(object, rejectFields, strict: true) else { return mismatch }
        return .success(.reject(message: object.object("error").text("message")))
    }

    /// A reply is a success or a failure, not both: `ok` picks which of `result` and `error` it must carry.
    private static func reply(_ object: [String: JSONValue]) -> Result<Frame, DecodeError> {
        guard let ok = object["ok"]?.boolValue else { return mismatch }
        let outcome = ok ? req("result", .record) : req("error", replyErrorRule)
        let fields: [Field] = [kindIs("reply"), req("requestId", .requestId), req("ok", .bool), outcome, extensions]
        guard matchesObject(object, fields, strict: true) else { return mismatch }
        let requestId = object.text("requestId")
        if ok {
            return .success(.reply(requestId: requestId, ok: true, result: object.object("result"), error: nil))
        }
        let error = object.object("error")
        guard let code = ProtocolErrorCode(rawValue: error.text("code")) else { return mismatch }
        let replyError = ReplyError(code: code, message: error.text("message"))
        return .success(.reply(requestId: requestId, ok: false, result: nil, error: replyError))
    }

    /// An event frame carries exactly one body. Both present, or neither, is refused even when each part is valid.
    private static func event(_ object: [String: JSONValue]) -> Result<Frame, DecodeError> {
        guard matchesObject(object, eventFields, strict: true) else { return mismatch }
        let hasEvent = object["event"] != nil
        let hasController = object["controller"] != nil
        guard hasEvent != hasController else {
            return refuse(.invalid, "An event frame carries exactly one of event or controller.")
        }
        let body: EventBody
        if hasEvent {
            let fields = object.object("event")
            body = .event(type: fields.text("type"), fields: fields)
        } else {
            let fields = object.object("controller")
            body = .controller(kind: fields.text("kind"), fields: fields)
        }
        return .success(
            .event(
                sessionId: object.text("sessionId"),
                seq: object.whole("seq"),
                turnId: object.optionalText("turnId"),
                body: body
            )
        )
    }

    private static func assistant(_ object: [String: JSONValue]) -> Result<Frame, DecodeError> {
        guard matchesObject(object, assistantFields, strict: true) else { return mismatch }
        return .success(
            .assistant(
                rev: object.whole("rev"),
                state: object.text("state"),
                waiting: object.whole("waiting"),
                held: object.whole("held"),
                recording: object.texts("recording")
            )
        )
    }

    private static func live(_ object: [String: JSONValue]) -> Result<Frame, DecodeError> {
        guard matchesObject(object, liveFields, strict: true) else { return mismatch }
        return .success(
            .live(
                sessionId: object.text("sessionId"),
                running: object.flag("running"),
                waiting: object.flag("waiting"),
                unseen: object.flag("unseen")
            )
        )
    }

    private static func saved(_ object: [String: JSONValue]) -> Result<Frame, DecodeError> {
        guard matchesObject(object, savedFields, strict: true) else { return mismatch }
        return .success(.saved(deleted: object.texts("deleted")))
    }

    private static func pictures(_ object: [String: JSONValue]) -> Result<Frame, DecodeError> {
        guard matchesObject(object, picturesFields, strict: true) else { return mismatch }
        return .success(.pictures(jobs: object["jobs"]?.arrayValue ?? []))
    }

    private static func log(_ object: [String: JSONValue]) -> Result<Frame, DecodeError> {
        guard matchesObject(object, logFields, strict: true) else { return mismatch }
        return .success(.log(level: object.text("level"), text: object.text("text")))
    }

    // MARK: Refusals

    private static let mismatch = refuse(.invalid, "The frame does not match protocol version 1.")

    private static func refuse(_ code: DecodeErrorCode, _ message: String) -> Result<Frame, DecodeError> {
        .failure(DecodeError(code: code, message: message))
    }
}
