import Foundation
import Testing

@testable import Quail

struct WindowTargetTests {
    @Test func aTargetNamesTheStandardizedFolderSoTheSameFolderIsOneWindow() {
        let a = SessionTarget(folder: URL(fileURLWithPath: "/tmp/project/./"), mode: "code")
        let b = SessionTarget(folder: URL(fileURLWithPath: "/tmp/project"), mode: "code")
        #expect(a == b)
        #expect(a != SessionTarget(folder: URL(fileURLWithPath: "/tmp/project"), mode: "chat"))
    }

    @Test func theTitleIsTheFolderAndTheSubtitleTheModeAndModel() {
        #expect(WindowText.title(folder: URL(fileURLWithPath: "/Users/me/demo-project")) == "demo-project")
        #expect(WindowText.title(folder: nil) == "Quail")
        #expect(WindowText.subtitle(mode: "code", model: "ornith-1.5:9b") == "Code · ornith-1.5:9b")
        #expect(WindowText.subtitle(mode: "ask", model: "") == "Ask")
    }

    @Test func theConfigFileIsFoundAsTheEngineFindsIt() {
        let home = "/Users/me"
        #expect(QuailPaths.configFile(environment: [:], home: home).path == "/Users/me/.config/quail/config.toml")
        #expect(
            QuailPaths.configFile(environment: ["XDG_CONFIG_HOME": "/x"], home: home).path == "/x/quail/config.toml")
        #expect(
            QuailPaths.configFile(environment: ["QUAIL_CONFIG_DIR": "/q", "XDG_CONFIG_HOME": "/x"], home: home).path
                == "/q/config.toml")
        // Empty means unset, as with the engine's `||`.
        #expect(
            QuailPaths.configFile(environment: ["QUAIL_CONFIG_DIR": "", "XDG_CONFIG_HOME": ""], home: home).path
                == "/Users/me/.config/quail/config.toml")
    }

    @Test func recentTargetsPutTheNewestFirstListEachFolderOnceAndKeepEight() {
        let folders = (0..<10).map { SessionTarget(folder: URL(fileURLWithPath: "/p\($0)"), mode: "code") }
        var recent: [SessionTarget] = []
        for target in folders { recent = RecentTargets.adding(target, to: recent) }
        #expect(recent.count == RecentTargets.limit)
        #expect(recent.first?.path == "/p9")

        let chat = SessionTarget(folder: URL(fileURLWithPath: "/p3"), mode: "chat")
        recent = RecentTargets.adding(chat, to: recent)
        #expect(recent.first == chat)
        #expect(recent.filter { $0.path == "/p3" }.count == 1)
    }

    @Test func recentTargetsSurviveEncodingAndIgnoreGarbage() {
        let targets = [SessionTarget(folder: URL(fileURLWithPath: "/a b/é"), mode: "ask")]
        #expect(RecentTargets.decode(RecentTargets.encode(targets)) == targets)
        #expect(RecentTargets.decode("not json") == [])
        #expect(RecentTargets.decode("") == [])
    }
}

struct QuitAndOpenTests {
    @Test func quitAsksOnlyWhileSomethingRunsAndCountsTheWindows() {
        #expect(QuitPrompt.text(working: 0) == nil)
        #expect(QuitPrompt.text(working: 1)?.title == "Quail is still working in 1 window.")
        #expect(QuitPrompt.text(working: 3)?.title == "Quail is still working in 3 windows.")
    }

    @Test func onlyFoldersHandedToTheAppBecomeCodeWindows() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let file = dir.appendingPathComponent("notes.txt")
        try Data("x".utf8).write(to: file)

        let targets = OpenRequests.folderTargets([
            file, dir, dir.appendingPathComponent("missing"), URL(string: "https://example.com")!,
        ])
        #expect(targets == [SessionTarget(folder: dir, mode: "code")])
    }

    @MainActor @Test func theQueueIsTakenOnceSoOnlyOneWindowOpensEachFolder() throws {
        let dir = FileManager.default.temporaryDirectory
        let requests = OpenRequests()
        requests.add([dir])
        #expect(requests.take().count == 1)
        #expect(requests.take().isEmpty)
    }

    /// Launched cold with a folder (Open With, `open -a Quail <folder>`), SwiftUI opens no window, so no window was
    /// there to take the queue and the app sat with nothing on screen.
    @MainActor @Test func withNoWindowToTakeThemTheQueuedFoldersAreOpenedDirectly() throws {
        let dir = FileManager.default.temporaryDirectory
        let requests = OpenRequests()
        var opened: [SessionTarget] = []
        requests.opener = { opened.append($0) }
        requests.add([dir])
        requests.openUnclaimed()
        #expect(opened == [SessionTarget(folder: dir, mode: "code")])
        #expect(requests.take().isEmpty)
    }

    @MainActor @Test func foldersAWindowAlreadyTookAreNotOpenedTwice() throws {
        let requests = OpenRequests()
        var opened = 0
        requests.opener = { _ in opened += 1 }
        requests.add([FileManager.default.temporaryDirectory])
        _ = requests.take()
        requests.openUnclaimed()
        #expect(opened == 0)
    }
}

struct ContinueTargetTests {
    @Test func continuingIsTheSameWindowAsANewConversation() {
        let folder = URL(fileURLWithPath: "/tmp/quail-continue-test")
        let fresh = SessionTarget(folder: folder, mode: "code")
        let continuing = SessionTarget(folder: folder, mode: "code", continueLast: true)
        #expect(fresh == continuing)
        #expect(Set([fresh, continuing]).count == 1)
    }

    @Test func targetsStoredBeforeContinueExistedStillDecode() throws {
        let old = #"[{"path":"/p","mode":"code"}]"#
        let decoded = RecentTargets.decode(old)
        #expect(decoded.count == 1)
        #expect(decoded.first?.continueLast == false)
    }

    @Test func aFolderIsNamedByItsRealPathAsTheTerminalRecordsIt() throws {
        // /tmp is a link to /private/tmp on macOS; a session started there with `cd /tmp/x && quail` saves the real path.
        let dir = URL(fileURLWithPath: "/tmp").appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        #expect(SessionTarget(folder: dir, mode: "code").path == "/private/tmp/\(dir.lastPathComponent)")
    }
}

struct WindowRestoreTests {
    @Test func aWindowRemembersItsConversationAcrossARelaunch() throws {
        var target = SessionTarget(folder: URL(fileURLWithPath: "/tmp/project"), mode: "code")
        target.sessionId = "abc123"
        let restored = try JSONDecoder().decode(SessionTarget.self, from: JSONEncoder().encode(target))
        #expect(restored.sessionId == "abc123")
        // Still one window per folder and mode, whichever conversation it shows.
        #expect(restored == SessionTarget(folder: URL(fileURLWithPath: "/tmp/project"), mode: "code"))
    }

    @Test func aRestoredWindowResumesItsConversationInsteadOfStartingANewOne() {
        var target = SessionTarget(folder: URL(fileURLWithPath: "/tmp/project"), mode: "code")
        #expect(target.openParams["resume"] == nil)
        #expect(target.openParams["continue"] == .bool(false))
        target.sessionId = "abc123"
        #expect(target.openParams["resume"] == .string("abc123"))
        #expect(target.openParams["mode"] == .string("code"))
        #expect(target.openParams["continue"] == nil)
    }

    @Test func aTargetStoredBeforeSessionIdsStillDecodes() throws {
        let old = Data(#"{"path":"/tmp/p","mode":"chat"}"#.utf8)
        let target = try JSONDecoder().decode(SessionTarget.self, from: old)
        #expect(target.sessionId == nil)
    }
}
