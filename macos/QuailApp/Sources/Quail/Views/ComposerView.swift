import SwiftUI

/// Where the user types, with the session's state on a footer line: the auto switch, plan mode and what the engine
/// is doing (the mode and model are in the title bar). Return sends and Shift-Return starts a new line; while a turn runs, Stop (⌘.) takes the send
/// button's place, and the draft can still be edited.
struct ComposerView: View {
    @Bindable var model: SessionModel
    @FocusState private var focused: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            ZStack(alignment: .topLeading) {
                if model.draft.isEmpty {
                    Text(model.busy ? "Working… you can type your next message" : "Message Quail")
                        .foregroundStyle(.tertiary)
                        .padding(.leading, 5)
                        .padding(.top, 1)
                        .allowsHitTesting(false)
                }
                TextEditor(text: $model.draft)
                    .font(.body)
                    .scrollContentBackground(.hidden)
                    .scrollIndicators(.never)
                    .focused($focused)
                    .frame(minHeight: 22, maxHeight: 180)
                    .fixedSize(horizontal: false, vertical: true)
                    .onKeyPress(.return, phases: .down) { press in
                        if press.modifiers.contains(.shift) || press.modifiers.contains(.option) { return .ignored }
                        Task { await model.send() }
                        return .handled
                    }
            }
            .padding(.horizontal, 10)
            .padding(.top, 12)

            HStack(spacing: 8) {
                AutoModeToggle(model: model)
                if model.planMode { Pill(text: "Plan mode", systemImage: "list.bullet.clipboard", tint: .purple) }
                Spacer(minLength: 8)
                StatusIndicator(state: ComposerStatus.state(busy: model.busy, waiting: model.pendingDecision != nil))
                sendOrStop
            }
            .padding(.horizontal, 10)
            .padding(.bottom, 10)
        }
        .glassEffect(.regular, in: RoundedRectangle(cornerRadius: Theme.composerRadius))
        .onAppear { focused = true }
        .onTapGesture { focused = true }
    }

    @ViewBuilder
    private var sendOrStop: some View {
        if model.busy {
            Button {
                Task { await model.interrupt() }
            } label: {
                Image(systemName: "stop.fill").frame(width: 16, height: 16)
            }
            .buttonStyle(.glass)
            .buttonBorderShape(.circle)
            .controlSize(.large)
            .help("Stop this turn (⌘.)")
            .accessibilityLabel("Stop")
        } else {
            Button {
                Task { await model.send() }
            } label: {
                Image(systemName: "arrow.up").fontWeight(.semibold).frame(width: 16, height: 16)
            }
            .buttonStyle(.glassProminent)
            .buttonBorderShape(.circle)
            .controlSize(.large)
            .disabled(model.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            .help("Send (Return)")
            .accessibilityLabel("Send")
        }
    }
}

/// The switch for auto mode, as shift+tab in the terminal. It reads the engine's state rather than keeping its own,
/// so it shows what the engine will do even when a request to change it is refused.
struct AutoModeToggle: View {
    let model: SessionModel

    var body: some View {
        Button {
            Task { await model.setAuto(!model.auto) }
        } label: {
            Pill(
                text: model.auto ? "Auto" : "Ask first",
                systemImage: model.auto ? "bolt.fill" : "hand.raised",
                tint: model.auto ? .orange : .secondary)
        }
        .buttonStyle(.plain)
        .disabled(!model.canSetAuto)
        .accessibilityLabel("Auto mode")
        .accessibilityValue(model.auto ? "On" : "Off")
        .help(
            model.auto
                ? "Auto mode is on: edits and safe commands run without asking. Click to be asked first."
                : "Quail asks before it changes anything. Click to let edits and safe commands run without asking.")
    }
}

/// What the engine is doing, as the composer's footer shows it.
enum ComposerStatus: Equatable {
    case ready, working, waiting

    static func state(busy: Bool, waiting: Bool) -> ComposerStatus {
        if waiting { return .waiting }
        return busy ? .working : .ready
    }
}

private struct StatusIndicator: View {
    let state: ComposerStatus

    var body: some View {
        switch state {
        case .ready:
            EmptyView()
        case .working:
            HStack(spacing: 6) {
                ProgressView().controlSize(.mini)
                Text("Working…")
            }
            .font(.caption)
            .foregroundStyle(.secondary)
        case .waiting:
            Label("Waiting for you", systemImage: "hand.raised.fill")
                .font(.caption.weight(.medium))
                .foregroundStyle(.orange)
        }
    }
}
