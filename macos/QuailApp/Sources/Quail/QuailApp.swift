import AppKit
import SwiftUI

/// The Mac app: one window per conversation, each with its own engine process.
///
/// A conversation window is identified by its `SessionTarget` (folder and mode), so File ▸ Open Folder… brings an
/// open folder's window forward rather than starting a second engine on it, and macOS restores the windows that were
/// open at quit. A window with no target is the launcher.
@main
struct QuailApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate

    var body: some Scene {
        WindowGroup("Quail", id: "session", for: SessionTarget.self) { $target in
            SessionWindow(target: $target)
        }
        .defaultSize(width: 880, height: 720)
        .windowToolbarStyle(.unified)
        // Folders macOS hands the app go through AppDelegate and OpenRequests; left to itself, SwiftUI would also open
        // an empty window for each.
        .handlesExternalEvents(matching: [])
        .commands { AppCommands() }

        Settings {
            SettingsView()
        }
    }
}

/// Makes the app a regular, focused app even when it runs as a bare executable (`swift run Quail`), which macOS
/// otherwise treats as a background tool with no Dock icon and no key window.
///
/// It also asks before quitting mid-turn, and takes the folders macOS hands the app (the Dock, Open With).
@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApplication.shared.setActivationPolicy(.regular)
        NSApplication.shared.activate()
        Attention.shared.prepare()
    }

    func application(_ application: NSApplication, open urls: [URL]) {
        OpenRequests.shared.add(urls)
        // An open window takes the queue as soon as it changes; a moment later, whatever is left had no window to
        // take it (a cold launch with a folder), so it opens directly.
        Task {
            try? await Task.sleep(for: .milliseconds(300))
            OpenRequests.shared.openUnclaimed()
        }
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard let prompt = QuitPrompt.text(working: SessionModel.workingCount) else { return .terminateNow }
        let alert = NSAlert()
        alert.messageText = prompt.title
        alert.informativeText = prompt.detail
        alert.addButton(withTitle: "Quit")
        alert.addButton(withTitle: "Cancel")
        return alert.runModal() == .alertFirstButtonReturn ? .terminateNow : .terminateCancel
    }
}

/// The scene value the menus act on: the conversation in the key window.
struct FocusedSessionKey: FocusedValueKey {
    typealias Value = SessionModel
}

extension FocusedValues {
    var session: SessionModel? {
        get { self[FocusedSessionKey.self] }
        set { self[FocusedSessionKey.self] = newValue }
    }
}

/// One window: the launcher until it has a target, then that folder's conversation.
struct SessionWindow: View {
    @Binding var target: SessionTarget?
    @State private var model = SessionModel()
    @Environment(\.openWindow) private var openWindow
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        content
            .frame(minWidth: 560, minHeight: 420)
            .navigationTitle(WindowText.title(folder: target?.folder))
            .navigationSubtitle(target.map { WindowText.subtitle(mode: $0.mode, model: model.model) } ?? "")
            .modifier(FolderProxyIcon(folder: target?.folder))
            .focusedSceneValue(\.session, model)
            .toolbar { toolbar }
            .task(id: target) { await openTarget() }
            .onAppear(perform: openRequested)
            .onChange(of: OpenRequests.shared.pending) { openRequested() }
            .onDisappear { Task { await model.close() } }
    }

    @ViewBuilder
    private var content: some View {
        switch model.phase {
        case .launcher:
            if target == nil {
                LauncherView(onOpen: open)
            } else {
                Color.clear
            }
        case .connecting:
            ConnectingView(folder: model.folder, mode: model.mode)
        case .open:
            ConversationView(model: model)
        case .failed(let message):
            FailureView(folderName: model.folderName, message: message) {
                Task {
                    await model.reset()
                    target = nil
                }
            } onRetry: {
                Task {
                    await model.reset()
                    await openTarget()
                }
            }
        }
    }

    @ToolbarContentBuilder
    private var toolbar: some ToolbarContent {
        if model.phase == .open {
            ToolbarItem(placement: .primaryAction) {
                Button {
                    model.revealInFinder()
                } label: {
                    Label("Reveal in Finder", systemImage: "folder")
                }
                .help("Show this folder in the Finder")
            }
        }
    }

    /// The launcher hands a folder to its own window (or to the window already showing it) and closes itself, as
    /// Xcode's welcome window does.
    private func open(_ chosen: SessionTarget) {
        openWindow(value: chosen)
        dismiss()
    }

    /// Opens the folders macOS handed the app, then closes this window if it was only the launcher, so dropping a
    /// folder on the Dock icon of a closed app leaves that folder's window and no launcher beside it.
    private func openRequested() {
        let targets = OpenRequests.shared.take()
        guard !targets.isEmpty else { return }
        for next in targets { openWindow(value: next) }
        if target == nil, model.phase == .launcher { dismiss() }
    }

    private func openTarget() async {
        guard let target, model.phase == .launcher else { return }
        await model.open(target)
        // Remembered in the window's value, which macOS saves: a relaunch resumes this conversation.
        if let id = model.sessionId, self.target?.sessionId != id { self.target?.sessionId = id }
    }
}

/// The folder's icon in the title bar, which can be dragged and ⌘-clicked for its path, as a document window's is.
private struct FolderProxyIcon: ViewModifier {
    let folder: URL?

    func body(content: Content) -> some View {
        if let folder {
            content.navigationDocument(folder)
        } else {
            content
        }
    }
}

/// While the engine starts: the folder being opened, so a slow start reads as progress rather than a blank window.
struct ConnectingView: View {
    let folder: URL?
    let mode: String

    var body: some View {
        VStack(spacing: 14) {
            if let folder {
                Image(nsImage: NSWorkspace.shared.icon(forFile: folder.path))
                    .resizable()
                    .frame(width: 64, height: 64)
            }
            Text("Opening \(folder?.lastPathComponent ?? "")").font(.title3.weight(.semibold))
            HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text("Starting the engine in \(WindowText.modeName(mode)) mode…").foregroundStyle(.secondary)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

/// Why a conversation couldn't open or stopped, with the engine's own words, and the ways on: try again or go back
/// to the start window.
struct FailureView: View {
    let folderName: String
    let message: String
    let onBack: () -> Void
    let onRetry: () -> Void

    var body: some View {
        VStack(spacing: 16) {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.system(size: 36))
                .foregroundStyle(.orange)
            Text(folderName.isEmpty ? "Quail couldn't continue" : "Quail couldn't continue in \(folderName)")
                .font(.title2.weight(.semibold))
            ScrollView {
                Text(message)
                    .font(.callout)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(14)
            }
            .frame(maxWidth: 560, maxHeight: 220)
            .fixedSize(horizontal: false, vertical: true)
            .background(.quaternary.opacity(0.4), in: RoundedRectangle(cornerRadius: Theme.cardRadius))
            HStack(spacing: 10) {
                Button("Back to Start", action: onBack)
                Button("Try Again", action: onRetry)
                    .keyboardShortcut(.defaultAction)
            }
            .controlSize(.large)
        }
        .padding(40)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}
