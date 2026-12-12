import AppKit
import SwiftUI

/// The menu bar: File ▸ Open Folder… and Open Recent, and a Conversation menu for the key window. Each item is
/// enabled only when it can act, so the menu also tells the user what the window can do right now.
struct AppCommands: Commands {
    @FocusedValue(\.session) private var session
    @Environment(\.openWindow) private var openWindow
    @AppStorage(RecentTargets.key) private var recentStore = ""

    var body: some Commands {
        // The app delegate opens folders handed to the app before any window exists, through this.
        let _ = OpenRequests.shared.opener = { [openWindow] target in openWindow(value: target) }
        CommandGroup(after: .newItem) {
            Button("Open Folder…") {
                if let folder = FolderPanel.choose() {
                    openWindow(value: SessionTarget(folder: folder, mode: "code"))
                }
            }
            .keyboardShortcut("o")

            Menu("Open Recent") {
                let recent = RecentTargets.decode(recentStore)
                ForEach(recent, id: \.self) { target in
                    Button("\(target.folder.lastPathComponent) — \(WindowText.modeName(target.mode))") {
                        openWindow(value: target)
                    }
                }
                if !recent.isEmpty { Divider() }
                Button("Clear Menu") { RecentTargets.clear() }
                    .disabled(recent.isEmpty)
            }
        }

        CommandMenu("Conversation") {
            Button("Stop") { Task { await session?.interrupt() } }
                .keyboardShortcut(".", modifiers: .command)
                .disabled(session?.busy != true)

            Divider()

            Button("Allow Once") { Task { await session?.allowOnce() } }
                .keyboardShortcut(.return, modifiers: .command)
                .disabled(session?.pendingDecision?.choices.contains("yes") != true)
            Button("Decline") { Task { await session?.decline() } }
                .disabled(session?.pendingDecision == nil)

            Divider()

            Toggle(
                "Auto Mode",
                isOn: Binding(
                    get: { session?.auto == true },
                    set: { on in Task { await session?.setAuto(on) } })
            )
            .disabled(session?.canSetAuto != true)

            Divider()

            Button("Reveal in Finder") { session?.revealInFinder() }
                .keyboardShortcut("r", modifiers: [.command, .shift])
                .disabled(session?.folder == nil)
        }
    }
}

/// The open panel for choosing a project folder.
enum FolderPanel {
    @MainActor
    static func choose() -> URL? {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        panel.prompt = "Open"
        panel.message = "Choose the project folder Quail should work in."
        guard panel.runModal() == .OK else { return nil }
        return panel.url
    }
}
