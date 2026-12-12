import AppKit
import QuailProtocol
import UserNotifications

/// Something that happened in a conversation which the user may need to know about while the app is in the background.
enum AttentionEvent: Equatable {
    case approvalRequested(folder: String, verb: String, decisionId: String)
    /// `outcome` is "done", "interrupted" or "error", as the engine reports the end of a turn; `seconds` is how long
    /// the turn took.
    case turnFinished(folder: String, outcome: String, seconds: Double = .infinity)
    case engineStopped(folder: String)
}

/// The config's `[ui]` notify settings, as the engine reports them when a session opens: `notify` turns posted
/// notifications off (the Dock still bounces), and a finished turn shorter than `notifyAfter` seconds isn't news.
/// `notifyStyle` chooses between the bell and macOS notifications in the terminal; the app always posts.
struct NotifyPrefs: Equatable {
    var on: Bool
    var afterSeconds: Double

    /// Notify about everything, as tests and an engine that sends no settings expect.
    static let always = NotifyPrefs(on: true, afterSeconds: 0)

    init(on: Bool, afterSeconds: Double) {
        self.on = on
        self.afterSeconds = afterSeconds
    }

    /// From a `session.open` reply's `notify` object; missing values take the terminal's defaults (on, 20 s).
    init(reply: [String: JSONValue]) {
        let notify = reply["notify"]?.objectValue ?? [:]
        on = notify["on"]?.boolValue ?? true
        afterSeconds = notify["afterSeconds"]?.numberValue ?? 20
    }
}

/// How the Dock icon asks for attention. `untilActive` keeps bouncing until the user opens Quail, which suits an
/// approval the engine is waiting on; `once` bounces a single time for news that can wait.
enum Bounce: Equatable {
    case none, once, untilActive
}

/// What to do about one event: the Dock bounce and, when `title` is set, a notification. `id` names the notification,
/// so a second post for the same approval replaces the first instead of stacking.
struct AttentionAction: Equatable {
    var bounce: Bounce
    var title: String?
    var body: String?
    var id: String?
}

/// Maps events to actions. It holds no state and no AppKit calls, so the wording and the rules can be tested alone.
enum AttentionPolicy {
    /// What to do for an event. Nil when the app is frontmost: the window already shows it. With notifications off
    /// the bounce stays and nothing is posted.
    static func action(for event: AttentionEvent, appIsActive: Bool, prefs: NotifyPrefs = .always) -> AttentionAction? {
        guard var action = action(for: event, appIsActive: appIsActive, afterSeconds: prefs.afterSeconds) else {
            return nil
        }
        if !prefs.on {
            action.title = nil
            action.body = nil
            action.id = nil
        }
        return action
    }

    private static func action(for event: AttentionEvent, appIsActive: Bool, afterSeconds: Double) -> AttentionAction? {
        if appIsActive { return nil }
        switch event {
        case .approvalRequested(let folder, let verb, let decisionId):
            // No file path or command: a notification shows on the lock screen and in Notification Centre.
            return AttentionAction(
                bounce: .untilActive, title: "Quail is waiting for you",
                body: "It wants to \(DecisionText.object(verb)) in \(folder).", id: "approval-\(decisionId)")
        case .turnFinished(_, "done", let seconds) where seconds < afterSeconds:
            return nil
        case .turnFinished(let folder, "done", _):
            return AttentionAction(bounce: .once, title: "Finished in \(folder)", body: "The reply is ready.")
        case .turnFinished(let folder, "error", _):
            return AttentionAction(
                bounce: .once,
                title: "Stopped with an error in \(folder)",
                body: "Open Quail to see what happened.")
        case .turnFinished:
            // The user stopped it themselves; telling them again would be noise.
            return nil
        case .engineStopped(let folder):
            return AttentionAction(
                bounce: .once,
                title: "Quail's engine stopped in \(folder)",
                body: "Open the window to start it again.")
        }
    }
}

/// Bounces the Dock icon, posts notifications and shows the waiting-approval count as a Dock badge.
@MainActor
final class Attention {
    static let shared = Attention()

    /// UNUserNotificationCenter aborts in a bare executable (`swift run`), so notifications need a bundled .app.
    private var canNotify: Bool {
        Bundle.main.bundleURL.pathExtension == "app" && Bundle.main.bundleIdentifier != nil
    }

    /// Asks once for notification permission. The answer is ignored: a refusal just means no notifications.
    func prepare() {
        guard canNotify else { return }
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { _, _ in }
    }

    func handle(_ event: AttentionEvent, prefs: NotifyPrefs) {
        guard let action = AttentionPolicy.action(for: event, appIsActive: NSApp.isActive, prefs: prefs) else { return }
        switch action.bounce {
        case .none:
            break
        case .once:
            NSApp.requestUserAttention(.informationalRequest)
        case .untilActive:
            NSApp.requestUserAttention(.criticalRequest)
        }
        if let title = action.title {
            post(title: title, body: action.body ?? "", id: action.id ?? UUID().uuidString)
        }
    }

    /// Whether macOS lets the app post notifications, for Settings.
    func permissionText() async -> String {
        guard canNotify else { return NotificationStatusText.describe(.notDetermined, bundled: false) }
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        return NotificationStatusText.describe(settings.authorizationStatus, bundled: true)
    }

    /// Dock badge: the number of approvals waiting across windows; 0 clears it.
    func setWaitingApprovals(_ count: Int) {
        NSApp.dockTile.badgeLabel = count > 0 ? "\(count)" : nil
    }

    private func post(title: String, body: String, id: String) {
        guard canNotify else { return }
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.sound = .default
        let request = UNNotificationRequest(identifier: id, content: content, trigger: nil)
        UNUserNotificationCenter.current().add(request) { _ in }
    }
}

/// The notification permission in words, for Settings.
enum NotificationStatusText {
    static func describe(_ status: UNAuthorizationStatus, bundled: Bool) -> String {
        guard bundled else { return "Unavailable: only the bundled app (npm run mac:app) can post notifications" }
        switch status {
        case .authorized, .provisional, .ephemeral: return "Allowed"
        case .denied: return "Turned off: allow Quail in System Settings ▸ Notifications"
        case .notDetermined: return "Not asked yet: Quail asks the first time it starts"
        @unknown default: return "Unknown"
        }
    }
}
