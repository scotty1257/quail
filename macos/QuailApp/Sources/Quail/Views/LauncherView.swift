import AppKit
import SwiftUI

/// What a new window shows: pick a folder (or chat without one) and a mode.
struct LauncherView: View {
    let model: SessionModel
    @State private var mode = "code"
    @State private var recent = RecentFolders.all()

    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            Text("Quail").font(.largeTitle.bold())
            Text("Small local models, with you approving what they change.").foregroundStyle(.secondary)

            Picker("Mode", selection: $mode) {
                Text("Code").tag("code")
                Text("Chat").tag("chat")
                Text("Ask").tag("ask")
            }
            .pickerStyle(.segmented)
            .frame(maxWidth: 320)

            HStack {
                Button("Open Folder…") { chooseFolder() }
                    .keyboardShortcut("o")
                    .controlSize(.large)
                Button("New Chat") { open(FileManager.default.homeDirectoryForCurrentUser, mode: "chat") }
                    .controlSize(.large)
            }

            if !recent.isEmpty {
                Text("Recent").font(.headline).padding(.top, 8)
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(recent, id: \.path) { folder in
                        Button {
                            open(folder, mode: mode)
                        } label: {
                            HStack {
                                Image(systemName: "folder")
                                Text(folder.lastPathComponent).fontWeight(.medium)
                                Text(abbreviated(folder)).foregroundStyle(.secondary).lineLimit(1)
                            }
                        }
                        .buttonStyle(.link)
                    }
                }
            }
            Spacer()
        }
        .padding(40)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    private func chooseFolder() {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        panel.prompt = "Open"
        guard panel.runModal() == .OK, let url = panel.url else { return }
        open(url, mode: mode)
    }

    private func open(_ folder: URL, mode: String) {
        Task { await model.open(folder: folder, mode: mode) }
    }

    private func abbreviated(_ folder: URL) -> String {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        let path = folder.deletingLastPathComponent().path
        return path.hasPrefix(home) ? "~" + path.dropFirst(home.count) : path
    }
}
