import Foundation
import QuailClient
import QuailProtocol
import SwiftUI
import Testing

@testable import Quail

struct HelperEnvironmentTests {
    @Test func theHelperRunsWithoutColourAndWithTheUsualToolFolders() {
        let env = HelperLocator.helperEnvironment(base: ["PATH": "/usr/bin:/bin", "FORCE_COLOR": "1"], home: "/Users/me")
        #expect(env["NO_COLOR"] == "1")
        #expect(env["FORCE_COLOR"] == "0")
        #expect(env["PATH"]?.hasPrefix("/opt/homebrew/bin:") == true)
        #expect(env["PATH"]?.hasSuffix(":/usr/bin:/bin") == true)
    }
}

struct PlainTextTests {
    @Test func previewsDropTerminalEscapes() {
        #expect(PlainText.strip("\u{1b}[31mred\u{1b}[0m and \u{1b}]8;;http://x\u{07}link\u{1b}]8;;\u{07}") == "red and link")
        let rows = DiffPreview.rows("+\u{1b}[32madded\u{1b}[0m\n-gone")
        #expect(rows.map(\.text).allSatisfy { !$0.contains("\u{1b}") })
    }
}

struct NetworkRiskTests {
    @Test func aNetworkCallIsNamedAndColouredAsGoingOnline() {
        #expect(DecisionText.risk(.network) == "Goes online")
        #expect(DecisionText.riskSymbol(.network) == "network")
        #expect(Theme.color(for: .network) != Theme.color(for: .exec))
        #expect(DecisionText.risk(.exec) == "Runs commands")
    }
}

struct CapabilityTests {
    @Test func theAppAsksForWhatItUsesAndNamesWhatAHelperLacks() {
        #expect(HelperConnection.requiredCapabilities == ["session", "turn", "decision"])
        #expect(HelperConnection.missing(from: ["session", "turn", "decision", "commands"]).isEmpty)
        #expect(HelperConnection.missing(from: ["session", "turn"]) == ["decision"])
    }
}

struct AnnouncementTests {
    @Test func voiceOverHearsWhatIsWaitingAndWhatFailed() {
        #expect(AccessibilityText.approval(verb: "Edit", label: "greet.py") == "Quail is waiting for you: Edit greet.py")
        #expect(AccessibilityText.failure("The engine stopped.") == "Quail stopped: The engine stopped.")
    }
}
