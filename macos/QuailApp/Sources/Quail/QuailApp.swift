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
            VStack(spacing: 12) {
                ProgressView()
                Text("Starting the engine for \(model.folderName)…").foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        case .open:
            ConversationView(model: model)
        case .failed(let message):
            FailureView(message: message) {
                Task {
                    await model.reset()
                    target = nil
                }
            }
        }
    }

    @ToolbarContentBuilder
    private var toolbar: some ToolbarContent {
        if model.phase == .open {
            ToolbarItemGroup(placement: .primaryAction) {
                AutoModeToggle(model: model)
                if model.busy {
                    ProgressView().controlSize(.small).help("Working…")
                }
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
        await model.open(folder: target.folder, mode: target.mode, continueLast: target.continueLast)
    }
}

/// The toolbar switch for auto mode. It reads the engine's state rather than keeping its own, so it shows what the
/// engine will do even when a request to change it is refused.
struct AutoModeToggle: View {
    let model: SessionModel

    var body: some View {
        Toggle(isOn: Binding(get: { model.auto }, set: { on in Task { await model.setAuto(on) } })) {
            Label("Auto", systemImage: model.auto ? "bolt.fill" : "bolt")
        }
        .toggleStyle(.button)
        .tint(.orange)
        .disabled(!model.canSetAuto)
        .help(
            model.auto
                ? "Auto mode is on: edits and safe commands run without asking. Click to be asked first."
                : "Auto mode is off: Quail asks before it changes anything. Click to let edits and safe commands run.")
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

struct FailureView: View {
    let message: String
    let onBack: () -> Void

    var body: some View {
        VStack(spacing: 16) {
            Image(systemName: "exclamationmark.triangle").font(.largeTitle).foregroundStyle(.orange)
            ScrollView {
                Text(message).textSelection(.enabled).frame(maxWidth: 520, alignment: .leading)
            }
            .frame(maxHeight: 240)
            Button("Back", action: onBack).keyboardShortcut(.defaultAction)
        }
        .padding(32)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}
