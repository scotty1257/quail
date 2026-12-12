import QuailProtocol
import Testing
import UserNotifications

@testable import Quail

/// Attention is for a Quail that is in the background: a turn on a local model takes minutes, so people switch away,
/// and an approval nobody sees is declined after 30 s. When the app is frontmost the window already shows the event,
/// so nothing bounces and nothing is posted.
struct AttentionTests {
    @Test func everyEventIsSilentWhileTheAppIsActive() {
        let events: [AttentionEvent] = [
            .approvalRequested(folder: "demo-project", verb: "Edit", decisionId: "d1"),
            .turnFinished(folder: "demo-project", outcome: "done"),
            .turnFinished(folder: "demo-project", outcome: "error"),
            .turnFinished(folder: "demo-project", outcome: "interrupted"),
            .engineStopped(folder: "demo-project"),
        ]
        for event in events {
            #expect(AttentionPolicy.action(for: event, appIsActive: true) == nil)
        }
    }

    @Test func anApprovalInTheBackgroundBouncesUntilTheAppIsOpened() {
        let action = AttentionPolicy.action(
            for: .approvalRequested(folder: "demo-project", verb: "Edit", decisionId: "d1"), appIsActive: false)
        #expect(
            action
                == AttentionAction(
                    bounce: .untilActive, title: "Quail is waiting for you",
                    body: "It wants to edit a file in demo-project.", id: "approval-d1"))
    }

    @Test func aFinishedTurnInTheBackgroundBouncesOnceWithTheReply() {
        let action = AttentionPolicy.action(
            for: .turnFinished(folder: "demo-project", outcome: "done"), appIsActive: false)
        #expect(
            action
                == AttentionAction(
                    bounce: .once, title: "Finished in demo-project", body: "The reply is ready."))
    }

    @Test func aTurnThatErrorsInTheBackgroundSaysSo() {
        let action = AttentionPolicy.action(
            for: .turnFinished(folder: "demo-project", outcome: "error"), appIsActive: false)
        #expect(
            action
                == AttentionAction(
                    bounce: .once,
                    title: "Stopped with an error in demo-project",
                    body: "Open Quail to see what happened."))
    }

    @Test func aTurnTheUserInterruptedIsNotNotified() {
        #expect(
            AttentionPolicy.action(
                for: .turnFinished(folder: "demo-project", outcome: "interrupted"), appIsActive: false) == nil)
    }

    @Test func aStoppedEngineInTheBackgroundBouncesOnce() {
        let action = AttentionPolicy.action(for: .engineStopped(folder: "demo-project"), appIsActive: false)
        #expect(
            action
                == AttentionAction(
                    bounce: .once,
                    title: "Quail's engine stopped in demo-project",
                    body: "Open the window to start it again."))
    }

    @Test func anApprovalNotificationNamesNoPathOrCommand() {
        let action = AttentionPolicy.action(
            for: .approvalRequested(folder: "demo-project", verb: "Run", decisionId: "d2"), appIsActive: false)
        #expect(action?.body == "It wants to run a command in demo-project.")
    }

    @Test func notifyOffKeepsTheBounceButPostsNothing() {
        let off = NotifyPrefs(on: false, afterSeconds: 20)
        let approval = AttentionPolicy.action(
            for: .approvalRequested(folder: "p", verb: "Edit", decisionId: "d1"), appIsActive: false, prefs: off)
        #expect(approval?.bounce == .untilActive)
        #expect(approval?.title == nil)
        let done = AttentionPolicy.action(
            for: .turnFinished(folder: "p", outcome: "done", seconds: 60), appIsActive: false, prefs: off)
        #expect(done?.title == nil)
    }

    @Test func aShortTurnIsNotNotifiedUnderNotifyAfter() {
        let prefs = NotifyPrefs(on: true, afterSeconds: 20)
        #expect(
            AttentionPolicy.action(
                for: .turnFinished(folder: "p", outcome: "done", seconds: 5), appIsActive: false, prefs: prefs) == nil)
        #expect(
            AttentionPolicy.action(
                for: .turnFinished(folder: "p", outcome: "done", seconds: 25), appIsActive: false, prefs: prefs)?.title
                == "Finished in p")
    }

    @Test func notifyPrefsComeFromTheOpenReplyWithTheTerminalsDefaults() {
        #expect(NotifyPrefs(reply: ["notify": .object(["on": .bool(false), "afterSeconds": .number(5)])])
            == NotifyPrefs(on: false, afterSeconds: 5))
        #expect(NotifyPrefs(reply: [:]) == NotifyPrefs(on: true, afterSeconds: 20))
    }

    @Test func settingsSayWhetherNotificationsAreAllowed() {
        #expect(NotificationStatusText.describe(.authorized, bundled: true) == "Allowed")
        #expect(NotificationStatusText.describe(.denied, bundled: true).contains("System Settings"))
        #expect(NotificationStatusText.describe(.notDetermined, bundled: true).contains("Not asked yet"))
        #expect(NotificationStatusText.describe(.authorized, bundled: false).contains("bundled app"))
    }
}
