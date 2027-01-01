/// The params of each client → helper method, mirroring src/engine/protocol/intents.ts. Every object is strict, so a
/// client can't put a shell command or a path into a method that has no such field.
enum Methods {
    /// The four verbs, or a note the model should read instead, or the command with the user's edits. A question's is
    /// the number of the option chosen (1.13), or of those ticked, each once, with the user's own words (1.31).
    static let answer: Rule = .anyOf([
        .oneOf(["yes", "always", "project", "no"]),
        .strict([req("feedback", .string)]),
        .strict([req("edit", .record)]),
        .strict([req("pick", .sequence)]),
        .strict([
            req("picks", .strict([req("options", .refined(.array(.sequence), isTickedList)), opt("words", .string)])),
        ]),
    ])

    /// The name of an image sent with a message: the hash of its data, so it can't name a file.
    static let sentImageId: Rule = .matches("[0-9a-f]{64}")

    /// The id of a picture in the library, which can't name another file.
    static let pictureId: Rule = .matches("[0-9]{4}-[0-9]{2}-[0-9]{2}-[0-9a-f]{8}")
    static let pictureShape: Rule = .oneOf(["square", "portrait", "landscape"])
    static let pictureQuality: Rule = .oneOf(["quick", "best"])
    /// Base64 of at most this many characters.
    private static func base64(max: Int) -> Rule {
        .refined(.text(min: 1, max: max)) { satisfies($0, .matches("[A-Za-z0-9+/]+={0,2}")) }
    }

    private static let sessionId = req("sessionId", .nonEmptyString)
    private static let uid = req("uid", .nonEmptyString)
    /// An absolute path no longer than the engine takes from a page.
    private static let shortPath: Rule = .refined(.text(min: 1, max: 4096)) { satisfies($0, .absolutePath) }
    private static let clipId = req("clipId", .text(min: 1, max: 64))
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

    /// An egg chosen for a project (src/art/egglook.ts): names from its sets, and a seed that arranges the markings.
    private static let egg: Rule = .strict([
        req(
            "shell",
            .oneOf(["cream", "olive", "sage", "grey", "tan", "butter", "rose", "clay", "sky", "lilac"])),
        req("marks", .oneOf(["umber", "charcoal", "rust", "moss", "navy", "plum"])),
        req("pattern", .oneOf(["speckles", "blotches", "bands", "zigzag", "plain"])),
        req("seed", .refined(.count) { ($0.numberValue ?? .infinity) < 4_294_967_296 }),
    ])

    /// The params fields of each method. The keys are the method names a request may carry.
    static let paramFields: [String: [Field]] = [
        "session.open": [
            req("cwd", .absolutePath),
            opt("mode", .oneOf(["code", "work", "chat", "ask"])),
            opt("resume", .nonEmptyString),
            opt("continue", .bool),
            opt("model", .nonEmptyString),
            opt("today", .bool),
        ],
        "session.snapshot": [sessionId],
        "session.close": [sessionId],
        // 1.7: what the conversation changed in its folder. 1.15: where its context goes. Read-only, mid-turn too.
        "session.diff": [sessionId, req("scope", .oneOf(["session", "turn"]))],
        "session.context": [sessionId],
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
        // 1.5: `spoken` when the owner said it aloud and will hear the answer.
        "turn.submit": [
            sessionId, req("text", .string), opt("images", .array(.string)), opt("queue", .bool), opt("spoken", .bool),
        ],
        // 1.25: the turn to stop (null for a command such as /compact) and the engine that numbered it.
        "turn.interrupt": [
            sessionId, opt("turnId", .anyOf([.nonEmptyString, .null])), opt("generation", .nonEmptyString),
        ],
        "session.setAuto": [sessionId, req("auto", .bool)],
        // The newest queued message, or the one at `index` (oldest first) whose words the client saw as `text`.
        // Send both or neither: the zod schema refuses half a name, which this flat field list can't say. 1.25: its
        // `id` beside them.
        "queue.recall": [sessionId, opt("index", .count), opt("text", .string), opt("id", .string)],
        // 1.20: run that queued message now.
        "queue.send": [sessionId, req("index", .count), req("text", .string), opt("id", .string)],
        "decision.answer": [sessionId, req("decisionId", .nonEmptyString), req("answer", answer)],
        // 1.16: with a conversation, its project's own commands and skills too.
        "command.list": [opt("sessionId", .nonEmptyString)],
        // 1.25: the images of the message it starts. 1.35: the first is the picture that /image edits.
        "command.invoke": [sessionId, req("line", .string), opt("images", .array(.string))],
        // 1.25: the clipboard took the text of a copy effect.
        "copy.done": [sessionId, req("copyId", .text(min: 1, max: 64))],
        // Hub (1.1): a client that comes back follows a running conversation from where it left off.
        "session.attach": [sessionId, req("afterSeq", .count), opt("generation", .nonEmptyString)],
        // 1.25: what the engine replied to an earlier request, `asked`, whose reply was lost.
        "request.outcome": [opt("sessionId", .nonEmptyString), req("asked", .text(min: 1, max: 64))],
        "session.live": [],
        "prompt.answer": [sessionId, req("promptId", .nonEmptyString), req("value", .anyOf([.string, .null]))],
        // 1.11: a picture a tool saved, by its path. 1.25: or an image sent with a message, by its id. One of the two,
        // which FrameDecoder checks.
        "image.read": [sessionId, opt("path", shortPath), opt("sent", sentImageId)],
        // Data methods (1.1, hub only): the web pages' sessions, memory, settings and diagnostics. The engine also
        // checks the numeric ranges and list lengths; the app only needs the shapes.
        "sessions.list": [
            opt("mode", .nonEmptyString), opt("query", .string), opt("limit", whole(1...500)),
            // 1.25: a conversation to list too, however old. 1.30: match titles alone. 1.32: only this folder's.
            opt("include", .nonEmptyString), opt("titles", .bool), opt("folder", shortPath),
        ],
        // 1.3: one saved conversation at a glance, for a list's Quick inspect. Read-only.
        "sessions.inspect": [sessionId],
        "sessions.rename": [sessionId, req("title", .nonEmptyString)],
        // 1.5: pin a saved conversation to the top of the lists, or unpin it. Its last-active time does not change.
        "sessions.pin": [sessionId, req("pinned", .bool)],
        // 1.30: a window its owner can see shows the conversation's last reply, so its New reply mark goes. turnId is
        // the last turn whose end it shows: a mark from a newer one stays.
        "sessions.seen": [sessionId, opt("turnId", .nonEmptyString)],
        "sessions.delete": [req("sessionIds", .array(.nonEmptyString))],
        // 1.24: `after` is the last memory a cut list gave.
        "memory.list": [
            opt("kind", .nonEmptyString), opt("query", .string), opt("entity", .count), opt("after", .nonEmptyString),
        ],
        "memory.add": [req("text", .nonEmptyString)],
        // 1.25: `was` is the text the edit was opened with.
        "memory.edit": [uid, req("text", .nonEmptyString), opt("was", .string)],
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
        // 1.36: the Money page, for the operator (the desktop app) alone.
        "money.overview": [opt("month", MoneyShapes.month)],
        "money.transactions": [
            opt("q", .text(min: 0, max: 200)), opt("accountId", .sequence),
            opt("category", .anyOf([MoneyShapes.category, .null])), opt("from", MoneyShapes.day),
            opt("to", MoneyShapes.day), opt("before", .strict([req("on", MoneyShapes.day), req("id", .sequence)])),
        ],
        // The zod schema also wants a category or a note, and a category for `always`, which this flat list can't say.
        "money.edit": [
            req("ids", .arrayOf(.sequence, min: 1, max: 1000)), opt("category", .anyOf([MoneyShapes.category, .null])),
            opt("note", .anyOf([.text(min: 0, max: 1000), .null])), opt("always", .bool),
        ],
        "money.unpair": [req("id", .sequence)],
        "money.pair": [req("id", .sequence), req("with", .sequence)],
        "money.account.save": [
            opt("id", .sequence), req("name", MoneyShapes.accountName), req("kind", MoneyShapes.accountKind),
            opt("currency", .matches("[A-Z]{3}")),
            opt("balance", .strict([req("cents", MoneyShapes.cents), req("on", MoneyShapes.balanceDay)])),
        ],
        "money.account.remove": [req("id", .sequence)],
        "money.balance": [req("accountId", .sequence), req("cents", MoneyShapes.cents), req("on", MoneyShapes.balanceDay)],
        "money.budget": [
            req("category", MoneyShapes.category), req("cents", .anyOf([MoneyShapes.centsFromZero, .null])),
        ],
        "money.holding.save": [
            opt("id", .sequence), req("accountId", .sequence), req("symbol", .text(min: 0, max: 100)),
            opt("units", .text(min: 0, max: 40)), req("costCents", MoneyShapes.centsFromZero),
            opt("fund", MoneyShapes.fund),
        ],
        "money.holding.remove": [req("id", .sequence)],
        "money.rules": [],
        "money.rule.remove": [req("id", .sequence)],
        // Nor can it say that `part` is at most `parts`.
        "money.upload": [
            MoneyShapes.upload, req("part", .sequence), req("parts", whole(1...1024)), req("text", MoneyShapes.part),
        ],
        "money.preview": MoneyShapes.statement,
        "money.import": MoneyShapes.statement,
        "money.imports": [],
        "money.undo": [req("importId", .sequence)],
        "money.suggest": [],
        "money.layout": [req("layout", .arrayOf(MoneyShapes.widget, min: 0, max: MoneyShapes.widgetIds.count))],
        "models.unload": [],
        "doctor.run": [],
        "stats.get": [opt("days", .count)],
        "models.list": [],
        "files.complete": [sessionId, req("prefix", .string)],
        "projects.list": [],
        "projects.clone": [req("url", .nonEmptyString), opt("name", .nonEmptyString)],
        "projects.remove": [req("name", .nonEmptyString)],
        // 1.32: the Projects page: what a card says of each folder (git, the saved conversations), and a clone's pin.
        "projects.glance": [req("paths", .arrayOf(shortPath, min: 1, max: 100))],
        "projects.pin": [req("name", .text(min: 1, max: 64)), req("pinned", .bool)],
        // 1.33: the egg its owner chose for a clone, or null for the one of its name.
        "projects.egg": [req("name", .text(min: 1, max: 64)), req("egg", .anyOf([egg, .null]))],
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
        // 1.5, hub only: speech in and out. A clip goes as base64 pieces under one id.
        "voice.transcribe.start": [],
        "voice.transcribe.append": [clipId, req("data", base64(max: 524_288))],
        "voice.transcribe.finish": [clipId],
        "voice.transcribe.cancel": [clipId],
        // The zod schema trims the text before it measures it, which this flat field list can't say.
        "voice.synthesize": [req("text", .text(min: 1, max: 200))],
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
        // 1.34.
        "assistant.goOn": [req("grant", .sequence)],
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
        // 1.40. `want.add` takes the words alone, or with `ok` what was understood; `tone.set` takes a nudge with `for`,
        // or an address with `unread`. FrameDecoder checks which.
        "assistant.nudge.react": [
            req("id", .sequence), req("reaction", .oneOf(["opened", "done", "later", "quiet", "sooner"])),
        ],
        "assistant.nudge.draft": [req("id", .sequence)],
        "assistant.want.add": [
            req("words", .text(min: 1, max: 1000)), opt("ok", .trueValue), opt("who", .text(min: 0, max: 100)),
            opt("when", .oneOf(["at_once", "soon", "summary"])), opt("every", .bool),
            opt("by", .text(min: 0, max: 10)), said,
        ],
        "assistant.want.end": [req("id", .sequence), opt("keep", .trueValue)],
        "assistant.tone.set": [
            opt("nudge", .sequence), opt("for", .oneOf(["person", "anyone"])),
            opt("address", .text(min: 0, max: 320)), req("say", .oneOf(["digest", "never", "sooner", "unread"])),
        ],
        "assistant.tone.end": [req("id", .sequence)],
        "assistant.digest": [opt("before", .sequence)],
        // 1.35, hub only: the pictures drawn on this Mac, for the operator (the desktop app) alone.
        "pictures.list": [],
        "pictures.draw": [
            req("prompt", .text(min: 1, max: 8000)), req("shape", pictureShape), req("quality", pictureQuality),
            opt("from", .anyOf([.strict([req("picture", pictureId)]), .strict([req("image", base64(max: 983_040))])])),
        ],
        "pictures.again": [req("id", pictureId)],
        "pictures.stop": [req("jobId", .text(min: 1, max: 64))],
        "pictures.remove": [req("id", pictureId)],
        "pictures.read": [req("id", pictureId), req("which", .oneOf(["full", "thumb"]))],
    ]
}

/// Whether ticked options are at least one and each is there once.
private func isTickedList(_ options: JSONValue) -> Bool {
    let numbers = (options.arrayValue ?? []).compactMap(\.numberValue)
    return !numbers.isEmpty && Set(numbers).count == numbers.count
}
