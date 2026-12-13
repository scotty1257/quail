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
    private static let uid = req("uid", .nonEmptyString)

    /// The params fields of each method. The keys are the method names a request may carry.
    static let paramFields: [String: [Field]] = [
        "session.open": [
            req("cwd", .absolutePath),
            opt("mode", .oneOf(["code", "chat", "ask"])),
            opt("resume", .nonEmptyString),
            opt("continue", .bool),
            opt("model", .nonEmptyString),
            opt("today", .bool),
        ],
        "session.snapshot": [sessionId],
        "session.close": [sessionId],
        // 1.3: retry the last message, send one again with new text, or delete one, named by the `turn` number its
        // turn.started carried. Each takes everything after the message with it.
        "session.revise": [
            sessionId,
            req("action", .oneOf(["retry", "edit", "delete"])),
            opt("turn", .sequence),
            opt("text", .string),
        ],
        // 1.2: the whole conversation as the file /export writes, for a client's Share menu. Read-only.
        "session.share": [sessionId, req("format", .oneOf(["html", "markdown"]))],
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
        // Data methods (1.1, hub only): the web pages' sessions, memory, settings and diagnostics. The engine also
        // checks the numeric ranges and list lengths; the app only needs the shapes.
        "sessions.list": [opt("mode", .nonEmptyString), opt("query", .string), opt("limit", .count)],
        // 1.3: one saved conversation at a glance, for a list's Quick inspect. Read-only.
        "sessions.inspect": [sessionId],
        "sessions.rename": [sessionId, req("title", .nonEmptyString)],
        "sessions.delete": [req("sessionIds", .array(.nonEmptyString))],
        "memory.list": [opt("kind", .nonEmptyString), opt("query", .string), opt("entity", .count)],
        "memory.add": [req("text", .nonEmptyString)],
        "memory.edit": [uid, req("text", .nonEmptyString)],
        "memory.forget": [uid],
        "memory.restore": [uid],
        "memory.undo": [],
        "memory.history": [uid],
        "memory.people": [],
        "memory.profile": [opt("rebuild", .bool)],
        "episodes.list": [opt("query", .string)],
        "config.fields": [],
        "config.set": [req("key", .nonEmptyString), req("value", .anyOf([.string, .number, .bool]))],
        "doctor.run": [],
        "stats.get": [opt("days", .count)],
        "models.list": [],
        "files.complete": [sessionId, req("prefix", .string)],
        "projects.list": [],
        "projects.clone": [req("url", .nonEmptyString), opt("name", .nonEmptyString)],
        "projects.remove": [req("name", .nonEmptyString)],
    ]
}
