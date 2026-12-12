import QuailProtocol
import SwiftUI

/// The one place the user answers an approval: what the engine wants to do, how risky it is, the preview, and
/// exactly the answers the engine offered. Declining sits on the left and allowing on the right, with Allow once as
/// the prominent button, as in a Mac alert.
///
/// Return never allows: an approval must be a deliberate click (or Conversation ▸ Allow Once, ⌘Return), so a Return
/// meant for the composer can't run a command. Escape declines.
struct DecisionCard: View {
    let decision: PendingDecision
    let onAnswer: (JSONValue) -> Void
    @State private var feedback = ""
    @State private var askingFeedback = false
    @FocusState private var feedbackFocused: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            header
                .padding(14)
            if let preview = decision.preview, !preview.isEmpty {
                PreviewView(rows: DiffPreview.rows(preview))
                    .padding(.horizontal, 14)
            }
            footer
                .padding(14)
        }
        .glassEffect(.regular.tint(tint.opacity(0.08)), in: RoundedRectangle(cornerRadius: Theme.composerRadius))
        .overlay(RoundedRectangle(cornerRadius: Theme.composerRadius).strokeBorder(tint.opacity(0.45)))
        .id(decision.decisionId)
    }

    private var tint: Color { Theme.color(for: decision.risk) }

    private var header: some View {
        HStack(alignment: .center, spacing: 12) {
            Image(systemName: ToolText.symbol(decision.tool))
                .font(.title3)
                .foregroundStyle(tint)
                .frame(width: 34, height: 34)
                .background(tint.opacity(0.15), in: RoundedRectangle(cornerRadius: 9))
            VStack(alignment: .leading, spacing: 2) {
                Text(DecisionText.headline(decision.tool))
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Text(decision.label)
                    .font(.system(.body, design: .monospaced).weight(.medium))
                    .lineLimit(3)
                    .truncationMode(.middle)
                    .textSelection(.enabled)
            }
            Spacer(minLength: 8)
            Pill(text: DecisionText.risk(decision.risk), systemImage: DecisionText.riskSymbol(decision.risk), tint: tint)
        }
    }

    @ViewBuilder
    private var footer: some View {
        if askingFeedback {
            HStack(spacing: 8) {
                TextField("What should it do instead?", text: $feedback)
                    .textFieldStyle(.roundedBorder)
                    .focused($feedbackFocused)
                    .onSubmit(sendFeedback)
                    .onAppear { feedbackFocused = true }
                Button("Cancel") { askingFeedback = false }
                    .keyboardShortcut(.cancelAction)
                Button("Send", action: sendFeedback)
                    .buttonStyle(.borderedProminent)
                    .disabled(feedback.trimmingCharacters(in: .whitespaces).isEmpty)
            }
        } else {
            let split = DecisionText.split(DecisionText.buttons(for: decision.choices))
            // One row when it fits; in a narrow window the allow buttons get their own row rather than truncating
            // an answer the user has to read before clicking.
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 8) {
                    ForEach(split.decline, id: \.answer) { button(for: $0) }
                    Spacer(minLength: 12)
                    ForEach(split.allow, id: \.answer) { button(for: $0) }
                }
                VStack(alignment: .trailing, spacing: 8) {
                    HStack(spacing: 8) {
                        Spacer(minLength: 0)
                        ForEach(split.allow, id: \.answer) { button(for: $0) }
                    }
                    HStack(spacing: 8) {
                        Spacer(minLength: 0)
                        ForEach(split.decline, id: \.answer) { button(for: $0) }
                    }
                }
            }
            .controlSize(.large)
        }
    }

    @ViewBuilder
    private func button(for choice: DecisionText.Choice) -> some View {
        switch choice.answer {
        case "no":
            Button(choice.title) { onAnswer(.string("no")) }
                .keyboardShortcut(.cancelAction)
                .help("Decline (Esc)")
        case "feedback":
            Button(choice.title) { askingFeedback = true }
        case "yes":
            Button {
                onAnswer(.string("yes"))
            } label: {
                HStack(spacing: 6) {
                    Text(choice.title)
                    Text("⌘↩").font(.caption).opacity(0.7)
                }
            }
            .buttonStyle(.borderedProminent)
            .help("Allow once (⌘Return)")
        default:
            Button(choice.title) { onAnswer(.string(choice.answer)) }
        }
    }

    private func sendFeedback() {
        let text = feedback.trimmingCharacters(in: .whitespaces)
        guard !text.isEmpty else { return }
        onAnswer(.object(["feedback": .string(text)]))
    }
}

/// An approval preview: a diff with a line-number gutter and tinted added and removed lines, or plain text. It is as
/// tall as its content up to a limit, then scrolls.
private struct PreviewView: View {
    let rows: [DiffRow]
    @State private var contentHeight: CGFloat = 0
    @State private var viewportWidth: CGFloat = 0

    /// Tall enough for a typical edit, short enough that the buttons stay on screen in a small window.
    private let maxHeight: CGFloat = 260

    var body: some View {
        ScrollView([.vertical, .horizontal]) {
            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
                    line(row)
                }
            }
            .padding(.vertical, 6)
            .frame(minWidth: viewportWidth, alignment: .leading)
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { contentHeight = $0 }
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { viewportWidth = $0 }
        .frame(height: min(max(contentHeight, 24), maxHeight))
        .font(.system(.callout, design: .monospaced))
        .background(.background.opacity(0.55), in: RoundedRectangle(cornerRadius: 10))
        .clipShape(RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(.quaternary))
    }

    @ViewBuilder
    private func line(_ row: DiffRow) -> some View {
        switch row.kind {
        case .gap:
            Text("⋯").foregroundStyle(.tertiary).padding(.leading, 18).padding(.vertical, 2)
        case .note:
            Text(row.text.isEmpty ? " " : row.text)
                .foregroundStyle(rows.allSatisfy { $0.kind == .note } ? .primary : .secondary)
                .textSelection(.enabled)
                .padding(.horizontal, 12)
                .fixedSize()
        default:
            HStack(spacing: 0) {
                Text(row.number ?? "")
                    .foregroundStyle(.tertiary)
                    .frame(width: 40, alignment: .trailing)
                Text(marker(row.kind))
                    .foregroundStyle(color(row.kind))
                    .frame(width: 22)
                Text(row.text.isEmpty ? " " : row.text)
                    .foregroundStyle(row.kind == .context ? .secondary : .primary)
                    .textSelection(.enabled)
                    .fixedSize()
                    .padding(.trailing, 12)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(color(row.kind).opacity(row.kind == .context ? 0 : 0.16))
        }
    }

    private func marker(_ kind: DiffRow.Kind) -> String {
        switch kind {
        case .added: "+"
        case .removed: "−"
        default: ""
        }
    }

    private func color(_ kind: DiffRow.Kind) -> Color {
        switch kind {
        case .added: .green
        case .removed: .red
        default: .clear
        }
    }
}

/// The words on the decision card. Kept apart from the view so they read as one list.
enum DecisionText {
    struct Choice: Equatable {
        let answer: String
        let title: String
    }

    /// One button per offered answer, in the order the engine offered them. `edit` needs an editor this version
    /// doesn't have yet, so it is left out; every other offered answer is shown.
    static func buttons(for choices: [String]) -> [Choice] {
        choices.compactMap { answer in
            switch answer {
            case "yes": Choice(answer: answer, title: "Allow once")
            case "always": Choice(answer: answer, title: "Allow for this session")
            case "project": Choice(answer: answer, title: "Always allow in this project")
            case "no": Choice(answer: answer, title: "Decline")
            case "feedback": Choice(answer: answer, title: "Decline with feedback…")
            default: nil
            }
        }
    }

    /// The buttons split for the card: declining on the left, allowing on the right with Allow once last, nearest the
    /// corner the eye ends on. Within each side the engine's order is kept.
    static func split(_ choices: [Choice]) -> (decline: [Choice], allow: [Choice]) {
        let decline = choices.filter { $0.answer == "no" || $0.answer == "feedback" }
        let allow = choices.filter { $0.answer != "no" && $0.answer != "feedback" }
        let once = allow.filter { $0.answer == "yes" }
        return (decline.reversed(), allow.filter { $0.answer != "yes" }.reversed() + once)
    }

    /// The line above the label: what is being asked, in words.
    static func headline(_ tool: String) -> String {
        switch tool {
        case "plan": "Quail has a plan and wants your go-ahead"
        default: "Quail wants to \(verb(tool).lowercased())"
        }
    }

    static func verb(_ tool: String) -> String {
        switch tool {
        case "edit_file": "Edit"
        case "write_file": "Write"
        case "run_command": "Run"
        case "plan": "Approve plan"
        default: ToolText.verb(tool)
        }
    }

    static func risk(_ risk: Risk) -> String {
        switch risk {
        case .safe: "Read only"
        case .write: "Changes files"
        default: "Runs commands"
        }
    }

    static func riskSymbol(_ risk: Risk) -> String {
        switch risk {
        case .safe: "eye"
        case .write: "pencil"
        default: "exclamationmark.triangle.fill"
        }
    }
}
