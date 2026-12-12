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

struct HelperLogTests {
    @Test func aFailureIsWrittenWhereSettingsCanShowIt() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("quail-log-\(UUID().uuidString)")
        let log = HelperLog(directory: dir)
        try log.record(folder: "/Users/me/demo", reason: "The engine stopped (exit code 1).", stderr: "line 1\nError: boom\n")
        let text = try String(contentsOf: log.file, encoding: .utf8)
        #expect(text.contains("/Users/me/demo"))
        #expect(text.contains("The engine stopped (exit code 1)."))
        #expect(text.contains("Error: boom"))
        #expect(log.tail(lines: 1) == "Error: boom")
        #expect(HelperLog(directory: dir.appendingPathComponent("none")).tail(lines: 5) == nil)
    }

    @Test func theLogLivesInTheUsersLibraryLogs() {
        #expect(HelperLog.defaultDirectory(home: "/Users/me").path == "/Users/me/Library/Logs/Quail")
    }
}
