/// The params of each client → helper method, mirroring src/desktop/protocol/intents.ts. Every object is strict, so a
/// client can't put a shell command or a path into a method that has no such field.
enum Methods {
    /// The four verbs, or a note the model should read instead, or the command with the user's edits.
    static let answer: Rule = .anyOf([
        .oneOf(["yes", "always", "project", "no"]),
        .strict([req("feedback", .string)]),
        .strict([req("edit", .record)]),
    ])

    private static let sessionId = req("sessionId", .nonEmptyString)

    /// The params fields of each method. The keys are the thirteen method names a request may carry.
    static let paramFields: [String: [Field]] = [
        "session.open": [
            req("cwd", .absolutePath),
            opt("mode", .oneOf(["code", "chat", "ask"])),
            opt("resume", .nonEmptyString),
            opt("continue", .bool),
            opt("model", .nonEmptyString),
        ],
        "session.snapshot": [sessionId],
        "session.close": [sessionId],
        "turn.submit": [sessionId, req("text", .string), opt("images", .array(.string)), opt("queue", .bool)],
        "turn.interrupt": [sessionId],
        "session.setAuto": [sessionId, req("auto", .bool)],
        "queue.recall": [sessionId],
        "decision.answer": [sessionId, req("decisionId", .nonEmptyString), req("answer", answer)],
        "command.list": [],
        "command.invoke": [sessionId, req("line", .string)],
        // Hub (1.1): a client that comes back follows a running conversation from where it left off.
        "session.attach": [sessionId, req("afterSeq", .count)],
        "session.live": [],
        "prompt.answer": [sessionId, req("promptId", .nonEmptyString), req("value", .anyOf([.string, .null]))],
    ]
}
