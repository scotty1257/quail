import Foundation
import Testing

@testable import Quail

/// The decision card puts declining on the left and allowing on the right, with Allow once last.
struct DecisionSplitTests {
    @Test func declineGoesLeftAndAllowOnceEndsTheRow() {
        let split = DecisionText.split(DecisionText.buttons(for: ["yes", "always", "project", "no", "feedback"]))
        #expect(split.decline.map(\.answer) == ["feedback", "no"])
        #expect(split.allow.map(\.answer) == ["project", "always", "yes"])
    }

    @Test func aPlanAsksForAGoAheadRatherThanAVerb() {
        #expect(DecisionText.headline("plan") == "Quail has a plan and wants your go-ahead")
        #expect(DecisionText.headline("run_command") == "Quail wants to run")
    }
}

/// A compaction says how full the context was as a share of it, never as a count.
struct CompactionTextTests {
    @Test func aFinishedCompactionSaysThePercentageTheEngineSent() {
        #expect(CompactionText.line(state: .done, before: 0.867) == "Compacted the conversation: the context was 87% full")
        #expect(CompactionText.line(state: .done, before: 1.04) == "Compacted the conversation: the context was 104% full")
    }

    @Test func withoutAShareItSaysOnlyThatItHappened() {
        #expect(CompactionText.line(state: .done, before: nil) == "Compacted the conversation")
        #expect(CompactionText.line(state: .done, before: 0) == "Compacted the conversation")
        #expect(CompactionText.line(state: .running, before: nil) == "Compacting the conversation…")
    }
}

struct ComposerStatusTests {
    @Test func aWaitingApprovalOutranksWorking() {
        #expect(ComposerStatus.state(busy: true, waiting: true) == .waiting)
        #expect(ComposerStatus.state(busy: true, waiting: false) == .working)
        #expect(ComposerStatus.state(busy: false, waiting: false) == .ready)
    }
}

/// The transcript follows new output only while the user is reading its end.
struct ScrollFollowTests {
    @Test func nearTheEndFollowsAndFurtherUpDoesNot() {
        #expect(ScrollFollow.isAtEnd(visibleMaxY: 950, contentHeight: 1000))
        #expect(!ScrollFollow.isAtEnd(visibleMaxY: 500, contentHeight: 1000))
    }
}

struct RecentTextTests {
    @Test func theHomeFolderIsWrittenAsATilde() {
        let home = "/Users/sam"
        #expect(RecentText.parentPath(URL(fileURLWithPath: "/Users/sam/source/quail"), home: home) == "~/source")
        #expect(RecentText.parentPath(URL(fileURLWithPath: "/Users/sam/quail"), home: home) == "~")
    }

    /// The old check was a bare prefix test, so /Users/samuel read as "~uel".
    @Test func aSiblingFolderThatSharesThePrefixIsNotHome() {
        #expect(RecentText.parentPath(URL(fileURLWithPath: "/Users/samuel/x"), home: "/Users/sam") == "/Users/samuel")
    }
}

struct EmptyConversationTests {
    @Test func everyModeOffersThreeStartingPoints() {
        for mode in ["code", "chat", "ask"] { #expect(EmptyConversation.suggestions(mode: mode).count == 3) }
        #expect(EmptyConversation.title(mode: "code", folder: "quail") == "Working in quail")
    }
}
