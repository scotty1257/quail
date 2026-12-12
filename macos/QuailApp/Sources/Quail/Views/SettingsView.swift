import AppKit
import SwiftUI
import UniformTypeIdentifiers

/// Quail ▸ Settings… (⌘,). Settings live in config.toml, shared with the quail command, so this window points at
/// that file rather than keeping a second copy of them.
struct SettingsView: View {
    @AppStorage(RecentTargets.key) private var recentStore = ""
    @State private var notificationStatus = "…"
    @AppStorage("engineVersion") private var engineVersion = ""
    private let configFile = QuailPaths.configFile

    var body: some View {
        Form {
            Section {
                LabeledContent("Config file") {
                    Text(configFile.path)
                        .font(.system(.callout, design: .monospaced))
                        .textSelection(.enabled)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
                HStack {
                    Button("Open config.toml") { openConfig() }
                        .disabled(!configExists)
                    Button("Reveal in Finder") { revealConfig() }
                }
            } header: {
                Text("Configuration")
            } footer: {
                Text(
                    "Models, approvals (autoApprove), search and keys are set in config.toml and shared with the quail "
                        + "command. A change applies to windows opened after it."
                )
                .font(.caption)
                .foregroundStyle(.secondary)
            }

            Section("Engine") {
                LabeledContent("Runs", value: HelperLocator.describe())
                LabeledContent("Version", value: engineVersion.isEmpty ? "Not started yet" : engineVersion)
                LabeledContent("Last failure") {
                    if let tail = HelperLog.standard.tail(lines: 12) {
                        ScrollView {
                            Text(tail)
                                .font(.system(.caption, design: .monospaced))
                                .textSelection(.enabled)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .frame(maxHeight: 140)
                    } else {
                        Text("None").foregroundStyle(.secondary)
                    }
                }
                Button("Reveal Engine Log in Finder") {
                    NSWorkspace.shared.activateFileViewerSelecting([HelperLog.standard.file])
                }
                .disabled(!FileManager.default.fileExists(atPath: HelperLog.standard.file.path))
            }

            Section {
                LabeledContent("Notifications", value: notificationStatus)
            } footer: {
                Text(
                    "Quail notifies you when a window in the background needs an approval or finishes a reply. Set "
                        + "notify = false under [ui] in config.toml to turn that off, and notifyAfter for how long a "
                        + "reply must take to be worth a notification."
                )
                .font(.caption)
                .foregroundStyle(.secondary)
            }

            Section("Recent folders") {
                Button("Clear Recent Folders") { RecentTargets.clear() }
                    .disabled(RecentTargets.decode(recentStore).isEmpty)
            }
        }
        .formStyle(.grouped)
        .task { notificationStatus = await Attention.shared.permissionText() }
        .frame(width: 540)
        .fixedSize(horizontal: false, vertical: true)
    }

    private var configExists: Bool {
        FileManager.default.fileExists(atPath: configFile.path)
    }

    /// Opens the file in the user's text editor: .toml has no default app on a stock Mac.
    private func openConfig() {
        guard let editor = NSWorkspace.shared.urlForApplication(toOpen: .plainText) else {
            NSWorkspace.shared.open(configFile)
            return
        }
        NSWorkspace.shared.open([configFile], withApplicationAt: editor, configuration: NSWorkspace.OpenConfiguration())
    }

    private func revealConfig() {
        let target = configExists ? configFile : configFile.deletingLastPathComponent()
        NSWorkspace.shared.activateFileViewerSelecting([target])
    }
}
