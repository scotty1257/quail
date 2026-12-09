import SwiftUI

/// Where the user types. Return sends and Shift-Return starts a new line; while a turn runs, Stop (⌘.) is always
/// there, and the draft can still be edited.
struct ComposerView: View {
    @Bindable var model: SessionModel
    @FocusState private var focused: Bool

    var body: some View {
        HStack(alignment: .bottom, spacing: 10) {
            ZStack(alignment: .topLeading) {
                if model.draft.isEmpty {
                    Text(model.busy ? "Working… you can type your next message" : "Message Quail")
                        .foregroundStyle(.tertiary)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 8)
                        .allowsHitTesting(false)
                }
                TextEditor(text: $model.draft)
                    .font(.body)
                    .scrollContentBackground(.hidden)
                    .focused($focused)
                    .frame(minHeight: 36, maxHeight: 160)
                    .fixedSize(horizontal: false, vertical: true)
                    .onKeyPress(.return, phases: .down) { press in
                        if press.modifiers.contains(.shift) || press.modifiers.contains(.option) { return .ignored }
                        Task { await model.send() }
                        return .handled
                    }
            }
            .padding(6)
            .background(.background, in: RoundedRectangle(cornerRadius: 8))
            .overlay(RoundedRectangle(cornerRadius: 8).stroke(.quaternary))

            if model.busy {
                Button {
                    Task { await model.interrupt() }
                } label: {
                    Label("Stop", systemImage: "stop.fill")
                }
                .keyboardShortcut(".", modifiers: .command)
                .controlSize(.large)
            } else {
                Button {
                    Task { await model.send() }
                } label: {
                    Label("Send", systemImage: "arrow.up")
                }
                .disabled(model.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                .controlSize(.large)
                .buttonStyle(.borderedProminent)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .onAppear { focused = true }
    }
}

/// Mode, model, folder and what the engine is doing, in one quiet line.
struct StatusLine: View {
    let model: SessionModel

    var body: some View {
        HStack(spacing: 14) {
            Text(model.mode.capitalized).fontWeight(.medium)
            if model.auto {
                Text("Auto")
                    .fontWeight(.semibold)
                    .foregroundStyle(.orange)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 1)
                    .background(.orange.opacity(0.15), in: Capsule())
                    .help("Auto mode: edits and safe commands run without asking. Set autoApprove = false in config.toml to be asked first.")
            }
            if model.planMode { Text("Plan mode") }
            Text(model.model).font(.system(.caption, design: .monospaced))
            Spacer()
            Text(state)
            if let folder = model.folder {
                Text(folder.path).lineLimit(1).truncationMode(.head).frame(maxWidth: 260, alignment: .trailing)
            }
        }
        .font(.caption)
        .foregroundStyle(.secondary)
        .padding(.horizontal, 16)
        .padding(.vertical, 6)
        .background(.bar)
    }

    private var state: String {
        if model.pendingDecision != nil { return "Waiting for you" }
        return model.busy ? "Working…" : "Ready"
    }
}
