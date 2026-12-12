import AppKit
import SwiftUI

/// What a new window shows, like Xcode's welcome window: the mode and the ways in on the left, recent folders on the
/// right. A folder dropped anywhere on it opens too.
struct LauncherView: View {
    let onOpen: (SessionTarget) -> Void
    @State private var mode = "code"
    @State private var dropping = false
    @AppStorage(RecentTargets.key) private var recentStore = ""

    var body: some View {
        HStack(spacing: 0) {
            start
                .frame(minWidth: 380, maxWidth: .infinity, maxHeight: .infinity)
            recentList
                .frame(width: 320)
                .frame(maxHeight: .infinity)
                .background(.background.secondary)
                .overlay(alignment: .leading) { Divider() }
        }
        .overlay {
            if dropping {
                RoundedRectangle(cornerRadius: 14)
                    .strokeBorder(Color.accentColor, style: StrokeStyle(lineWidth: 3, dash: [8]))
                    .background(Color.accentColor.opacity(0.06), in: RoundedRectangle(cornerRadius: 14))
                    .overlay {
                        Label("Open in \(WindowText.modeName(mode)) mode", systemImage: "folder.badge.plus")
                            .font(.title3.weight(.semibold))
                            .foregroundStyle(Color.accentColor)
                    }
                    .padding(10)
                    .allowsHitTesting(false)
            }
        }
        .dropDestination(for: URL.self) { urls, _ in
            guard let folder = urls.first(where: isFolder) else { return false }
            onOpen(SessionTarget(folder: folder, mode: mode))
            return true
        } isTargeted: { dropping = $0 }
    }

    private var start: some View {
        VStack(spacing: 0) {
            Spacer(minLength: 24)
            Image(nsImage: NSApp.applicationIconImage)
                .resizable()
                .frame(width: 88, height: 88)
            Text("Quail").font(.system(size: 30, weight: .bold)).padding(.top, 10)
            Text("Small local models, with you approving what they change.")
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .padding(.top, 4)

            HStack(spacing: 10) {
                ForEach(LauncherMode.all) { option in
                    ModeCard(option: option, selected: mode == option.id) { mode = option.id }
                }
            }
            .padding(.top, 28)

            VStack(spacing: 2) {
                ActionRow(title: "Open Folder…", detail: "Work in a project folder", systemImage: "folder", shortcut: "⌘O") {
                    if let folder = FolderPanel.choose() { onOpen(SessionTarget(folder: folder, mode: mode)) }
                }
                .keyboardShortcut("o")
                ActionRow(
                    title: "New Chat", detail: "A conversation in your home folder", systemImage: "bubble.left",
                    shortcut: nil
                ) {
                    onOpen(SessionTarget(folder: FileManager.default.homeDirectoryForCurrentUser, mode: "chat"))
                }
            }
            .frame(width: 392)
            .padding(.top, 20)

            Text("Or drop a folder on this window.")
                .font(.callout)
                .foregroundStyle(.tertiary)
                .padding(.top, 14)
            Spacer(minLength: 24)
        }
        .padding(.horizontal, 32)
    }

    @ViewBuilder
    private var recentList: some View {
        let recent = RecentTargets.decode(recentStore).filter { FileManager.default.fileExists(atPath: $0.path) }
        if recent.isEmpty {
            ContentUnavailableView(
                "No Recent Folders", systemImage: "clock",
                description: Text("Folders you open appear here, ready to continue."))
        } else {
            VStack(alignment: .leading, spacing: 0) {
                Text("Recent")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 20)
                    .padding(.top, 18)
                    .padding(.bottom, 6)
                ScrollView {
                    LazyVStack(spacing: 2) {
                        ForEach(recent, id: \.self) { target in
                            RecentRow(target: target, onOpen: onOpen)
                        }
                    }
                    .padding(.horizontal, 10)
                    .padding(.bottom, 10)
                }
            }
        }
    }

    private func isFolder(_ url: URL) -> Bool {
        (try? url.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) == true
    }
}

/// The three modes as the launcher offers them.
struct LauncherMode: Identifiable, Equatable {
    let id: String
    let title: String
    let detail: String
    let systemImage: String

    static let all = [
        LauncherMode(id: "code", title: "Code", detail: "Edits files and runs commands", systemImage: "hammer"),
        LauncherMode(id: "chat", title: "Chat", detail: "A general assistant", systemImage: "bubble.left.and.bubble.right"),
        LauncherMode(id: "ask", title: "Ask", detail: "Answers from the web", systemImage: "globe"),
    ]
}

/// A mode to choose: its symbol, name and what it does, so the choice explains itself.
private struct ModeCard: View {
    let option: LauncherMode
    let selected: Bool
    let onSelect: () -> Void
    @State private var hovering = false

    var body: some View {
        Button(action: onSelect) {
            VStack(spacing: 6) {
                Image(systemName: option.systemImage)
                    .font(.title2)
                    .foregroundStyle(selected ? Color.accentColor : .secondary)
                    .frame(height: 26)
                Text(option.title).fontWeight(.semibold)
                Text(option.detail)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.horizontal, 6)
            .frame(width: 124, height: 108)
            .background(
                RoundedRectangle(cornerRadius: Theme.cardRadius)
                    .fill(selected ? Color.accentColor.opacity(0.14) : Color.primary.opacity(hovering ? 0.07 : 0.04)))
            .overlay(
                RoundedRectangle(cornerRadius: Theme.cardRadius)
                    .strokeBorder(selected ? Color.accentColor : Color.clear, lineWidth: 1.5))
            .contentShape(RoundedRectangle(cornerRadius: Theme.cardRadius))
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
        .accessibilityLabel("\(option.title) mode: \(option.detail)")
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

/// A way in, as a wide row: symbol, title, a line of detail and its shortcut.
private struct ActionRow: View {
    let title: String
    let detail: String
    let systemImage: String
    let shortcut: String?
    let action: () -> Void
    @State private var hovering = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 12) {
                Image(systemName: systemImage)
                    .font(.title3)
                    .foregroundStyle(Color.accentColor)
                    .frame(width: 28)
                VStack(alignment: .leading, spacing: 1) {
                    Text(title).fontWeight(.medium)
                    Text(detail).font(.caption).foregroundStyle(.secondary)
                }
                Spacer()
                if let shortcut { Text(shortcut).font(.callout).foregroundStyle(.tertiary) }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 9)
            .background(RoundedRectangle(cornerRadius: 10).fill(Color.primary.opacity(hovering ? 0.07 : 0)))
            .contentShape(RoundedRectangle(cornerRadius: 10))
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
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
                .frame(width: 30, height: 30)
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
                Text(RecentText.parentPath(target.folder, home: FileManager.default.homeDirectoryForCurrentUser.path))
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.head)
            }
            Spacer(minLength: 0)
            if hovering {
                Button("Continue") { onOpen(continuing) }
                    .controlSize(.small)
                    .buttonStyle(.glass)
                    .help("Pick up the latest conversation in this folder")
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .background(RoundedRectangle(cornerRadius: 8).fill(Color.primary.opacity(hovering ? 0.07 : 0)))
        .contentShape(Rectangle())
    }
}

/// The words in a recent folder's row.
enum RecentText {
    /// The folder's parent with the home folder written "~", so "~/source" rather than "/Users/name/source".
    static func parentPath(_ folder: URL, home: String) -> String {
        let parent = folder.deletingLastPathComponent().path
        if parent == home { return "~" }
        return parent.hasPrefix(home + "/") ? "~" + parent.dropFirst(home.count) : parent
    }
}
