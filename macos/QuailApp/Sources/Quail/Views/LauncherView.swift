import AppKit
import SwiftUI

/// What a new window shows, like Xcode's welcome window: the ways in on the left, recent folders on the right. A
/// folder dragged onto it opens too.
struct LauncherView: View {
    let onOpen: (SessionTarget) -> Void
    @State private var mode = "code"
    @State private var dropping = false
    @AppStorage(RecentTargets.key) private var recentStore = ""

    var body: some View {
        HStack(spacing: 0) {
            actions
                .frame(minWidth: 300, maxWidth: .infinity, maxHeight: .infinity)
            Divider()
            recentList
                .frame(width: 300)
        }
        .overlay {
            if dropping {
                RoundedRectangle(cornerRadius: 12)
                    .strokeBorder(Color.accentColor, style: StrokeStyle(lineWidth: 3, dash: [8]))
                    .padding(8)
                    .allowsHitTesting(false)
            }
        }
        .dropDestination(for: URL.self) { urls, _ in
            guard let folder = urls.first(where: isFolder) else { return false }
            onOpen(SessionTarget(folder: folder, mode: mode))
            return true
        } isTargeted: { dropping = $0 }
    }

    private var actions: some View {
        VStack(spacing: 18) {
            Spacer()
            Image(nsImage: NSApp.applicationIconImage)
                .resizable()
                .frame(width: 96, height: 96)
            Text("Quail").font(.largeTitle.bold())
            Text("Small local models, with you approving what they change.")
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)

            Picker("Mode", selection: $mode) {
                Text("Code").tag("code")
                Text("Chat").tag("chat")
                Text("Ask").tag("ask")
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .frame(width: 240)
            .help("Code edits files and runs commands; Chat is a general assistant; Ask answers from the web")

            VStack(spacing: 8) {
                Button {
                    if let folder = FolderPanel.choose() { onOpen(SessionTarget(folder: folder, mode: mode)) }
                } label: {
                    Label("Open Folder…", systemImage: "folder").frame(width: 200)
                }
                .keyboardShortcut("o")
                Button {
                    onOpen(SessionTarget(folder: FileManager.default.homeDirectoryForCurrentUser, mode: "chat"))
                } label: {
                    Label("New Chat", systemImage: "bubble.left").frame(width: 200)
                }
            }
            .controlSize(.large)

            Text("Or drop a folder here.").font(.callout).foregroundStyle(.tertiary)
            Spacer()
        }
        .padding(32)
    }

    private var recentList: some View {
        let recent = RecentTargets.decode(recentStore).filter { FileManager.default.fileExists(atPath: $0.path) }
        return Group {
            if recent.isEmpty {
                Text("No Recent Folders")
                    .foregroundStyle(.tertiary)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                List(recent, id: \.self) { target in
                    RecentRow(target: target, onOpen: onOpen)
                }
                .listStyle(.sidebar)
            }
        }
        .background(.background.secondary)
    }

    private func isFolder(_ url: URL) -> Bool {
        (try? url.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) == true
    }
}

/// A recent folder. Clicking starts a new conversation; Continue (shown on hover, and in the context menu) picks up
/// the folder's latest saved one, as `quail -c` does in the terminal.
private struct RecentRow: View {
    let target: SessionTarget
    let onOpen: (SessionTarget) -> Void
    @State private var hovering = false

    var body: some View {
        Button {
            onOpen(target)
        } label: {
            label
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
        .contextMenu {
            Button("New Conversation") { onOpen(target) }
            Button("Continue Last Conversation") { onOpen(continuing) }
            Divider()
            Button("Reveal in Finder") { NSWorkspace.shared.activateFileViewerSelecting([target.folder]) }
            Button("Remove from Recents") { RecentTargets.remove(target) }
        }
    }

    private var continuing: SessionTarget {
        SessionTarget(folder: target.folder, mode: target.mode, continueLast: true)
    }

    private var label: some View {
        HStack(spacing: 10) {
            Image(nsImage: NSWorkspace.shared.icon(forFile: target.path))
                .resizable()
                .frame(width: 32, height: 32)
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(target.folder.lastPathComponent).fontWeight(.medium).lineLimit(1)
                    Text(WindowText.modeName(target.mode))
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1)
                        .background(.quaternary, in: Capsule())
                }
                Text(abbreviated(target.folder.deletingLastPathComponent().path))
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.head)
            }
            Spacer(minLength: 0)
            if hovering {
                Button("Continue") { onOpen(continuing) }
                    .controlSize(.small)
                    .help("Pick up the latest conversation in this folder")
            }
        }
        .padding(.vertical, 4)
        .contentShape(Rectangle())
    }

    private func abbreviated(_ path: String) -> String {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        return path.hasPrefix(home) ? "~" + path.dropFirst(home.count) : path
    }
}
