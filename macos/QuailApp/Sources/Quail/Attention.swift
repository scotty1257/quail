import AppKit
import UserNotifications

/// Something that happened in a conversation which the user may need to know about while the app is in the background.
enum AttentionEvent: Equatable {
    case approvalRequested(folder: String, verb: String, label: String)
    /// `outcome` is "done", "interrupted" or "error", as the engine reports the end of a turn.
    case turnFinished(folder: String, outcome: String)
    case engineStopped(folder: String)
}

/// How the Dock icon asks for attention. `untilActive` keeps bouncing until the user opens Quail, which suits an
/// approval the engine is waiting on; `once` bounces a single time for news that can wait.
enum Bounce: Equatable {
    case none, once, untilActive
}

/// What to do about one event: the Dock bounce and, when `title` is set, a notification.
struct AttentionAction: Equatable {
    var bounce: Bounce
    var title: String?
    var body: String?
}

/// Maps events to actions. It holds no state and no AppKit calls, so the wording and the rules can be tested alone.
enum AttentionPolicy {
    /// What to do for an event. Nil when the app is frontmost: the window already shows it.
    static func action(for event: AttentionEvent, appIsActive: Bool) -> AttentionAction? {
        if appIsActive { return nil }
        switch event {
        case .approvalRequested(let folder, let verb, let label):
            return AttentionAction(
                bounce: .untilActive, title: "Quail is waiting for you", body: "\(verb) \(label) in \(folder)")
        case .turnFinished(let folder, "done"):
            return AttentionAction(bounce: .once, title: "Finished in \(folder)", body: "The reply is ready.")
        case .turnFinished(let folder, "error"):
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

    func handle(_ event: AttentionEvent) {
        guard let action = AttentionPolicy.action(for: event, appIsActive: NSApp.isActive) else { return }
        switch action.bounce {
        case .none:
            break
        case .once:
            NSApp.requestUserAttention(.informationalRequest)
        case .untilActive:
            NSApp.requestUserAttention(.criticalRequest)
        }
        if let title = action.title {
            post(title: title, body: action.body ?? "")
        }
    }

    /// Dock badge: the number of approvals waiting across windows; 0 clears it.
    func setWaitingApprovals(_ count: Int) {
        NSApp.dockTile.badgeLabel = count > 0 ? "\(count)" : nil
    }

    private func post(title: String, body: String) {
        guard canNotify else { return }
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.sound = .default
        let request = UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil)
        UNUserNotificationCenter.current().add(request) { _ in }
    }
}
