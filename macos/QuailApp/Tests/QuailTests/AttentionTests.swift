import Testing

@testable import Quail

/// Attention is for a Quail that is in the background: a turn on a local model takes minutes, so people switch away,
/// and an approval nobody sees is declined after 30 s. When the app is frontmost the window already shows the event,
/// so nothing bounces and nothing is posted.
struct AttentionTests {
    @Test func everyEventIsSilentWhileTheAppIsActive() {
        let events: [AttentionEvent] = [
            .approvalRequested(folder: "demo-project", verb: "Edit", label: "greet.py"),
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
            for: .approvalRequested(folder: "demo-project", verb: "Edit", label: "greet.py"), appIsActive: false)
        #expect(
            action
                == AttentionAction(
                    bounce: .untilActive, title: "Quail is waiting for you", body: "Edit greet.py in demo-project"))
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
}
