import AppKit
import SwiftUI

/// The Mac app: one window per conversation, each with its own engine process.
@main
struct QuailApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate

    var body: some Scene {
        WindowGroup("Quail", id: "session") {
            SessionWindow()
        }
        .defaultSize(width: 880, height: 720)
    }
}

/// Makes the app a regular, focused app even when it runs as a bare executable (`swift run Quail`), which macOS
/// otherwise treats as a background tool with no Dock icon and no key window.
final class AppDelegate: NSObject, NSApplicationDelegate {
    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApplication.shared.setActivationPolicy(.regular)
        NSApplication.shared.activate()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        true
    }
}

/// One window: the launcher until a folder is open, then the conversation.
struct SessionWindow: View {
    @State private var model = SessionModel()

    var body: some View {
        Group {
            switch model.phase {
            case .launcher:
                LauncherView(model: model)
            case .connecting:
                VStack(spacing: 12) {
                    ProgressView()
                    Text("Starting the engine for \(model.folderName)…").foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            case .open:
                ConversationView(model: model)
            case .failed(let message):
                FailureView(message: message) { Task { await model.reset() } }
            }
        }
        .frame(minWidth: 560, minHeight: 420)
        .navigationTitle(model.phase == .launcher ? "Quail" : model.folderName)
        .onDisappear { Task { await model.close() } }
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
