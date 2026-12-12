import AppKit
import Foundation
import Observation
import QuailClient
import QuailProtocol
import QuailStore

/// One window's conversation: its helper process, its transcript and what the user can do next.
///
/// Every window runs its own helper, so a stuck or crashed engine takes down one conversation, never the app. Each
/// failure (no engine, a silent or incompatible engine, an engine that exits) becomes a `phase` the window shows with
/// what to do next, instead of a hang.
@MainActor
@Observable
final class SessionModel {
    enum Phase: Equatable {
        /// Choosing a folder and a mode.
        case launcher
        case connecting
        case open
        /// Something went wrong; the text says what and what to do next.
        case failed(String)
    }

    var phase: Phase = .launcher {
        didSet {
            // A failure replaces the conversation without moving focus, so VoiceOver would otherwise miss it.
            if case .failed(let text) = phase, phase != oldValue { AccessibilityText.announce(AccessibilityText.failure(text)) }
        }
    }
    var transcript: TranscriptState = .empty
    /// A turn is running (from turn.submit until turn.ended).
    var busy = false {
        didSet { Self.track(self, in: &Self.working, busy && !closing) }
    }
    var draft = ""
    /// Warnings and errors to show above the composer; the newest last.
    var banners: [String] = []
    /// Approvals the engine declined because nobody answered in time. The transcript records them as declined, and
    /// without this the user would read that as their own answer.
    private(set) var expiredDecisions: Set<String> = []

    private(set) var folder: URL?
    private(set) var mode = "code"
    private(set) var model = ""
    private(set) var title: String?
    private(set) var engineVersion = ""
    /// Auto and plan mode as the session opened; a `mode` event in the transcript takes over once one arrives.
    private var openedAuto = false
    private var openedPlanMode = false

    /// Edits and safe commands run without asking. The window must always show this: with autoApprove in the config,
    /// code mode starts in auto mode and the approval bar never appears for an edit.
    var auto: Bool { transcript.mode?.auto ?? openedAuto }
    var planMode: Bool { transcript.mode?.planMode ?? openedPlanMode }

    private(set) var sessionId: String?
    /// The transcript's rows, kept between redraws that don't change the transcript (see LayoutMemo).
    @ObservationIgnored let layout = LayoutMemo()
    /// `[ui]` notify settings from the engine, and when the running turn started (for notifyAfter).
    private var notifyPrefs = NotifyPrefs(on: true, afterSeconds: 20)
    private var turnStarted: Date?
    /// The exact text of each command the engine offered for editing, by decision (the label may decorate it).
    private var editableCommands: [String: String] = [:]
    private var connection: HelperConnection?
    private var pump: Task<Void, Never>?
    private var closing = false

    /// The approval the engine is waiting on: the newest approval block with no answer yet.
    var pendingDecision: PendingDecision? {
        guard busy else { return nil }
        for block in transcript.blocks.reversed() {
            if case .approval(let decisionId, let tool, let label, let risk, let preview, let choices, let answer) =
                block.kind
            {
                guard answer == nil else { return nil }
                return PendingDecision(
                    decisionId: decisionId, tool: tool, label: label, risk: risk, preview: preview, choices: choices,
                    command: editableCommands[decisionId])
            }
        }
        return nil
    }

    var folderName: String { folder?.lastPathComponent ?? "" }

    /// Starts a helper for `folder` and opens a conversation in it.
    /// Opens `folder` in `mode`, continuing its latest saved conversation when `continueLast` is set (the engine starts
    /// a new one when there is none).
    func open(_ target: SessionTarget) async {
        let folder = target.folder
        let mode = target.mode
        self.folder = folder
        self.mode = mode
        phase = .connecting
        transcript = .empty
        banners = []
        expiredDecisions = []
        RecentTargets.add(SessionTarget(folder: folder, mode: mode))

        let launch: HelperLaunch
        do {
            launch = try HelperLocator.launch(cwd: folder)
        } catch {
            phase = .failed(error.localizedDescription)
            return
        }
        let connection = HelperConnection(launch: launch)
        self.connection = connection
        pump = Task { [weak self] in
            for await message in connection.messages {
                self?.apply(message)
            }
        }
        do {
            let ready = try await connection.start(clientName: "Quail", clientVersion: AppInfo.version)
            engineVersion = ready.engineVersion
            UserDefaults.standard.set(ready.engineVersion, forKey: "engineVersion")
            var reply = try await connection.request("session.open", target.openParams)
            if case .error = reply, target.sessionId != nil {
                // The window's saved conversation is gone (deleted, or never saved because it had no turns): start a
                // new one in the same folder rather than leave the window failed.
                var fresh = target
                fresh.sessionId = nil
                reply = try await connection.request("session.open", fresh.openParams)
            }
            switch reply {
            case .ok(let result):
                sessionId = result["sessionId"]?.stringValue
                model = result["model"]?.stringValue ?? ""
                title = result["title"]?.stringValue
                openedAuto = result["auto"]?.boolValue ?? false
                openedPlanMode = result["planMode"]?.boolValue ?? false
                notifyPrefs = NotifyPrefs(reply: result)
                phase = .open
            case .error(_, let message):
                await fail(message, connection)
            }
        } catch {
            await fail(Self.describe(error, stderr: await connection.recentStderr()), connection)
        }
    }

    /// Sends the draft as a new turn. The draft is cleared only once the engine has taken it, so nothing typed is lost.
    func send() async {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, !busy, let connection, let sessionId else { return }
        busy = true
        do {
            let reply = try await connection.request(
                "turn.submit", ["sessionId": .string(sessionId), "text": .string(text)])
            switch reply {
            case .ok:
                if draft.trimmingCharacters(in: .whitespacesAndNewlines) == text { draft = "" }
            case .error(_, let message):
                busy = false
                banner(message)
            }
        } catch {
            busy = false
            banner(Self.describe(error, stderr: ""))
        }
    }

    /// Allows the pending decision once, from the Conversation menu (⌘↩).
    func allowOnce() async {
        guard let decision = pendingDecision, decision.choices.contains("yes") else { return }
        await answer(decision, with: .string("yes"))
    }

    func decline() async {
        guard let decision = pendingDecision else { return }
        await answer(decision, with: .string("no"))
    }

    func revealInFinder() {
        guard let folder else { return }
        NSWorkspace.shared.activateFileViewerSelecting([folder])
    }

    /// Whether auto mode can be switched now: the engine refuses while an approval waits, so the switch never answers
    /// one by itself.
    var canSetAuto: Bool { phase == .open && pendingDecision == nil }

    /// Turns auto mode on or off, the terminal's shift+tab. The window follows the engine's mode event, so a refused
    /// request leaves the switch as it was and says why.
    func setAuto(_ on: Bool) async {
        guard canSetAuto, let connection, let sessionId else { return }
        do {
            let reply = try await connection.request(
                "session.setAuto", ["sessionId": .string(sessionId), "auto": .bool(on)])
            switch reply {
            case .ok(let result):
                if let warning = result["warning"]?.stringValue { banner(warning) }
            case .error(_, let message):
                banner(message)
            }
        } catch {
            banner(Self.describe(error, stderr: ""))
        }
    }

    func interrupt() async {
        guard busy, let connection, let sessionId else { return }
        _ = try? await connection.request("turn.interrupt", ["sessionId": .string(sessionId)])
    }

    /// Answers the pending decision. A refused answer (stale or not offered) is shown, never retried.
    func answer(_ decision: PendingDecision, with answer: JSONValue) async {
        guard let connection, let sessionId else { return }
        do {
            let reply = try await connection.request(
                "decision.answer",
                ["sessionId": .string(sessionId), "decisionId": .string(decision.decisionId), "answer": answer])
            if case .error(_, let message) = reply { banner(message) }
        } catch {
            banner(Self.describe(error, stderr: ""))
        }
    }

    /// Saves and closes the conversation, then stops the helper. Called when the window closes.
    func close() async {
        closing = true
        guard let connection else { return }
        if let sessionId {
            _ = try? await connection.request("session.close", ["sessionId": .string(sessionId)], timeout: .seconds(10))
        }
        await connection.stop()
        pump?.cancel()
        Self.working.remove(ObjectIdentifier(self))
        Self.waiting.remove(ObjectIdentifier(self))
        Attention.shared.setWaitingApprovals(Self.waiting.count)
    }

    /// Back to the launcher after a failure.
    func reset() async {
        await close()
        closing = false
        connection = nil
        sessionId = nil
        busy = false
        phase = .launcher
    }

    func dismissBanner(at index: Int) {
        guard banners.indices.contains(index) else { return }
        banners.remove(at: index)
    }

    /// Shows `text` and stops the helper. `closing` is set first, so the helper's exit doesn't replace the reason.
    private func fail(_ text: String, _ connection: HelperConnection) async {
        closing = true
        phase = .failed(text)
        await recordFailure(text, connection)
        await connection.stop()
    }

    /// Keeps the failure and the engine's stderr in the helper log, which Settings shows.
    private func recordFailure(_ reason: String, _ connection: HelperConnection) async {
        try? HelperLog.standard.record(
            folder: folder?.path ?? "", reason: reason, stderr: await connection.recentStderr())
    }

    private func apply(_ message: HelperMessage) {
        switch message {
        case .event(let frame):
            guard frame.sessionId == sessionId || sessionId == nil else { return }
            transcript = reduce(transcript, seq: frame.seq, body: frame.body)
            if case .controller(let kind, let fields) = frame.body {
                if kind == "turn.started" {
                    busy = true
                    turnStarted = Date()
                }
                if kind == "turn.ended" { busy = false }
                if kind == "approval.expired", let id = fields["decisionId"]?.stringValue { expiredDecisions.insert(id) }
                if kind == "approval.requested", let id = fields["decisionId"]?.stringValue,
                    let command = fields["command"]?.stringValue
                {
                    editableCommands[id] = command
                }
                callAttention(kind: kind, fields: fields)
            }
            updateWaiting()
        case .log(let level, let text):
            if level == "warn" || level == "error" { banner(text) }
        case .exited(let code):
            busy = false
            updateWaiting()
            guard !closing else { return }
            Attention.shared.handle(.engineStopped(folder: folderName), prefs: notifyPrefs)
            let reason =
                "The engine stopped unexpectedly (exit code \(code)). Your conversation was saved up to the last finished turn. Quail ▸ Settings… shows the engine's last output."
            phase = .failed(reason)
            if let connection { Task { await recordFailure(reason, connection) } }
        }
    }

    /// Tells the user when the window needs them and the app is in the background (Attention decides whether).
    private func callAttention(kind: String, fields: [String: JSONValue]) {
        switch kind {
        case "approval.requested":
            let tool = fields["tool"]?.stringValue ?? ""
            let decisionId = fields["decisionId"]?.stringValue ?? ""
            AccessibilityText.announce(
                AccessibilityText.approval(verb: DecisionText.verb(tool), label: fields["label"]?.stringValue ?? ""))
            Attention.shared.handle(
                .approvalRequested(folder: folderName, verb: DecisionText.verb(tool), decisionId: decisionId),
                prefs: notifyPrefs)
        case "turn.ended":
            Attention.shared.handle(
                .turnFinished(
                    folder: folderName, outcome: fields["outcome"]?.stringValue ?? "done",
                    seconds: turnStarted.map { Date().timeIntervalSince($0) } ?? .infinity),
                prefs: notifyPrefs)
        default:
            break
        }
    }

    /// Windows with an approval waiting, across the app, for the Dock badge.
    private static var waiting = Set<ObjectIdentifier>()

    private func updateWaiting() {
        Self.track(self, in: &Self.waiting, pendingDecision != nil)
        Attention.shared.setWaitingApprovals(Self.waiting.count)
    }

    /// Windows with a turn running, across the app, for the question on quit.
    private static var working = Set<ObjectIdentifier>()

    /// How many windows have a turn running.
    static var workingCount: Int { working.count }

    private static func track(_ model: SessionModel, in set: inout Set<ObjectIdentifier>, _ member: Bool) {
        if member { set.insert(ObjectIdentifier(model)) } else { set.remove(ObjectIdentifier(model)) }
    }

    private func banner(_ text: String) {
        banners.append(text)
        if banners.count > 4 { banners.removeFirst(banners.count - 4) }
    }

    private static func describe(_ error: Error, stderr: String) -> String {
        let detail = stderr.split(separator: "\n").suffix(3).joined(separator: "\n")
        let base: String
        switch error as? ClientError {
        case .launchFailed(let why): base = "Quail couldn't start its engine: \(why)"
        case .handshakeTimedOut: base = "The engine didn't answer within 15 seconds. Check that Node works, then try again."
        case .incompatible(let why): base = why
        case .exited(let code): base = "The engine stopped (exit code \(code))."
        case .requestTimedOut: base = "The engine didn't answer in time. Try again."
        case .encodingFailed(let why): base = "Quail couldn't send that: \(why)"
        case .notConnected: base = "The engine isn't running. Open the folder again."
        case nil: base = error.localizedDescription
        }
        return detail.isEmpty ? base : "\(base)\n\n\(detail)"
    }
}

/// An approval the engine is waiting on, with the answers it offered.
struct PendingDecision: Equatable {
    let decisionId: String
    let tool: String
    let label: String
    let risk: Risk
    let preview: String?
    let choices: [String]
    /// The command to edit when `choices` offers "edit"; without it the card leaves Edit out.
    var command: String? = nil

    /// The answers the card can show: "edit" only when the engine sent the command to edit.
    var shownChoices: [String] { command == nil ? choices.filter { $0 != "edit" } : choices }
}

enum AppInfo {
    static var version: String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "dev"
    }
}
