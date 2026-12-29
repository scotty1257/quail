/// The params of each client → helper method, mirroring src/engine/protocol/intents.ts. Every object is strict, so a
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
    /// The model whose values a tune method is about, and the mode whose temperature applies while none is set.
    private static let tuned = [
        req("model", .text(min: 1, max: 500)), req("mode", .oneOf(["code", "work", "chat", "ask"])),
    ]

    /// What the owner read before they agreed to a standing yes, which the engine compares with what it would be now.
    private static let said = opt("said", .text(min: 0, max: 20_000))
    /// The data an assistant may look at (src/autonomy/view.ts SourceName).
    private static let sources = [
        "calendar", "reminders", "mail", "messages", "contacts", "apps", "screen", "weather", "pages", "schedules",
        "quail",
    ]
    private static let permissions = [
        "fullDisk", "calendar", "reminders", "contacts", "screen", "accessibility", "inputMonitoring", "microphone",
        "callAudio",
    ]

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
        // turn.ended carried. Each takes everything after the message with it.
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
        // The newest queued message, or the one at `index` (oldest first) whose words the client saw as `text`.
        // Send both or neither: the zod schema refuses half a name, which this flat field list can't say.
        "queue.recall": [sessionId, opt("index", .count), opt("text", .string)],
        "decision.answer": [sessionId, req("decisionId", .nonEmptyString), req("answer", answer)],
        "command.list": [],
        "command.invoke": [sessionId, req("line", .string)],
        // Hub (1.1): a client that comes back follows a running conversation from where it left off.
        "session.attach": [sessionId, req("afterSeq", .count), opt("generation", .nonEmptyString)],
        "session.live": [],
        "prompt.answer": [sessionId, req("promptId", .nonEmptyString), req("value", .anyOf([.string, .null]))],
        // Data methods (1.1, hub only): the web pages' sessions, memory, settings and diagnostics. The engine also
        // checks the numeric ranges and list lengths; the app only needs the shapes.
        "sessions.list": [opt("mode", .nonEmptyString), opt("query", .string), opt("limit", .count)],
        // 1.3: one saved conversation at a glance, for a list's Quick inspect. Read-only.
        "sessions.inspect": [sessionId],
        "sessions.rename": [sessionId, req("title", .nonEmptyString)],
        // 1.5: pin a saved conversation to the top of the lists, or unpin it. Its last-active time does not change.
        "sessions.pin": [sessionId, req("pinned", .bool)],
        // 1.30: a window its owner can see shows the conversation's last reply, so its New reply mark goes. turnId is
        // the last turn whose end it shows: a mark from a newer one stays.
        "sessions.seen": [sessionId, opt("turnId", .nonEmptyString)],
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
        // 1.24: tick a todo of the owner's list, or untick it, from its card.
        "todos.set": [req("id", .sequence), req("done", .bool)],
        "config.fields": [],
        "config.set": [req("key", .nonEmptyString), req("value", .anyOf([.string, .number, .bool]))],
        // 1.27: the /tune dialog. A `value` of null takes the owner's value out.
        "tune.get": tuned,
        "tune.set": tuned + [req("key", .text(min: 1, max: 50)), req("value", .anyOf([.number, .null]))],
        "tune.reload": tuned,
        // 1.30: the scheduled questions, for the operator (the desktop app) alone.
        "schedules.list": [],
        "schedules.add": [req("when", .text(min: 0, max: 100)), req("question", .text(min: 0, max: 4000))],
        "schedules.run": [req("id", .sequence)],
        "schedules.remove": [req("id", .sequence)],
        "models.unload": [],
        "doctor.run": [],
        "stats.get": [opt("days", .count)],
        "models.list": [],
        "files.complete": [sessionId, req("prefix", .string)],
        "projects.list": [],
        "projects.clone": [req("url", .nonEmptyString), opt("name", .nonEmptyString)],
        "projects.remove": [req("name", .nonEmptyString)],
        // 1.32: the Projects page: what a card says of each folder (git, the saved conversations), and a clone's pin.
        "projects.glance": [req("paths", .arrayOf(.absolutePath, min: 1, max: 100))],
        "projects.pin": [req("name", .text(min: 1, max: 64)), req("pinned", .bool)],
        // 1.12, hub only: the Extensions page. All but list and a skill's get are for the operator (the desktop app);
        // the engine checks names and origins against what is on disk. extensions.get of a skill sends origin (and
        // optionally sessionId); of a server, only name: the zod schema refuses the other mix, which this list can't say.
        "extensions.list": [opt("sessionId", .nonEmptyString)],
        "extensions.get": [
            req("kind", .oneOf(["skill", "server"])), req("name", .text(min: 1, max: 64)),
            opt("origin", .text(min: 1, max: 300)), opt("sessionId", .nonEmptyString),
        ],
        "extensions.skill.save": [
            req("name", .text(min: 1, max: 64)), req("description", .text(min: 0, max: 1000)),
            req("body", .text(min: 0, max: 262_144)), req("create", .bool),
        ],
        "extensions.skill.delete": [req("name", .text(min: 1, max: 64))],
        "extensions.mcp.save": [
            req("name", .text(min: 1, max: 64)), req("create", .bool), opt("command", .text(min: 0, max: 4096)),
            opt("args", .arrayOf(.text(min: 0, max: 4096), min: 0, max: 100)), opt("env", .record),
            opt("inheritEnv", .bool), opt("url", .text(min: 0, max: 4096)), opt("headers", .record),
            opt("cwd", .text(min: 0, max: 4096)), opt("enabled", .bool), opt("trust", .bool),
            opt("startup_timeout", .number),
        ],
        "extensions.mcp.remove": [req("name", .text(min: 1, max: 64))],
        "extensions.enable": [
            req("kind", .oneOf(["skill", "server", "plugin"])), req("id", .text(min: 1, max: 400)), req("enabled", .bool),
        ],
        "extensions.restart": [],
        // 1.4, hub only: the 3D viewer. The engine checks every piece name against the open part before the scene
        // changes, so these bound only the sizes. viewer.mesh is answered with a reply and then one binary message.
        "viewer.mesh": [sessionId],
        "viewer.snapshot": [
            sessionId, req("snapshotId", .text(min: 1, max: 64)), opt("png", .string),
            req(
                "visible",
                .arrayOf(.strict([req("name", ViewerShapes.piece), req("share", .numberIn(0...1))]), min: 0, max: 400)
            ),
            req("hiddenFlags", .arrayOf(.sequence, min: 0, max: 200)),
            opt("error", .text(min: 0, max: 300)),
        ],
        "viewer.camera": [sessionId, req("camera", ViewerShapes.camera)],
        "viewer.clip": [sessionId, req("clip", .anyOf([ViewerShapes.clip, .null]))],
        "viewer.select": [sessionId, req("selection", .arrayOf(ViewerShapes.piece, min: 0, max: 200))],
        "viewer.flag": [
            sessionId, opt("id", .sequence), opt("target", ViewerShapes.piece),
            opt("text", .text(min: 0, max: ViewerShapes.maxFlagText)), opt("remove", .bool),
        ],
        // 1.9, hub only: the Mockups pane. The engine checks every set and letter against the store before anything
        // changes, so these bound only the sizes.
        "mockup.html": [sessionId, req("set", MockupShapes.setName), req("letter", MockupShapes.letter)],
        "mockup.picture": [
            sessionId, req("pictureId", .text(min: 1, max: 64)), opt("png", .text(min: 0, max: 700_000)),
            opt("contentHeight", .sequence), req("outline", .text(min: 0, max: 4000)),
            opt("error", .text(min: 0, max: 300)),
        ],
        "mockup.open": [sessionId, req("set", MockupShapes.setName), req("letter", MockupShapes.letter)],
        "mockup.pick": [sessionId, req("set", MockupShapes.setName), req("letter", MockupShapes.letter)],
        "mockup.point": [
            sessionId, req("set", MockupShapes.setName), req("letter", MockupShapes.letter),
            req("tag", .text(min: 0, max: 16)), req("text", .text(min: 0, max: 60)), req("path", .text(min: 0, max: 120)),
        ],
        "mockup.keep": [
            sessionId, req("set", MockupShapes.setName), req("letter", MockupShapes.letter),
            req("path", .text(min: 1, max: 500)), opt("overwrite", .bool),
        ],
        // 1.33, hub only: the assistant that works by itself. Three of the zod schemas say more than this flat list
        // can: `allow` takes exactly one of effect, grant and starter (a place only with a starter), `setUp` takes from
        // and by together or not at all, and `phone` takes one of believe and forget.
        "assistant.get": [],
        "assistant.receipts": [
            opt("before", .sequence), opt("find", .text(min: 0, max: 200)),
            opt("ids", .arrayOf(.sequence, min: 0, max: 50)),
        ],
        "assistant.answer": [
            req("id", .sequence), req("digest", .text(min: 1, max: 128)), req("answer", .oneOf(["yes", "no"])),
            opt("why", .text(min: 0, max: 20_000)), opt("edit", .record), opt("fromNowOn", .bool), said,
        ],
        "assistant.reply": [req("question", .sequence), req("answer", .string)],
        "assistant.takeBack": [req("id", .sequence)],
        "assistant.sendNow": [req("id", .sequence)],
        "assistant.settle": [req("id", .sequence), req("happened", .bool)],
        "assistant.again": [req("id", .sequence)],
        "assistant.wrong": [req("id", .sequence)],
        "assistant.pause": [opt("until", .sequence)],
        "assistant.resume": [],
        "assistant.notNow": [req("effect", .sequence), opt("forGood", .bool)],
        "assistant.allow": [
            opt("effect", .sequence), opt("grant", .sequence), opt("starter", .text(min: 1, max: 100)),
            opt("place", .text(min: 0, max: 500)), said,
        ],
        "assistant.renew": [req("grant", .sequence)],
        "assistant.end": [req("grant", .sequence)],
        "assistant.refresh": [req("source", .oneOf(sources))],
        "assistant.permission": [req("name", .oneOf(permissions))],
        "assistant.setUp": [
            req("outcome", .oneOf(["day", "mail"])), req("choice", .oneOf(["yes", "here", "no"])),
            opt("from", .text(min: 0, max: 500)), opt("by", .oneOf(["car", "bike", "foot"])), said,
        ],
        "assistant.mailSetup": [
            req("address", .text(min: 0, max: 320)), req("password", .text(min: 0, max: 1000)),
            opt("user", .text(min: 0, max: 320)), opt("imap", .text(min: 0, max: 300)),
            opt("smtp", .text(min: 0, max: 300)),
        ],
        "assistant.phone": [opt("believe", .text(min: 1, max: 400)), opt("forget", .text(min: 1, max: 400))],
    ]
}
