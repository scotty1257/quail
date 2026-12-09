import QuailProtocol
import SwiftUI

/// The one place the user answers an approval: what the engine wants to do, how risky it is, the preview, and
/// exactly the answers the engine offered.
///
/// Return never allows: an approval must be a deliberate click (or Conversation ▸ Allow Once, ⌘Return), so a Return
/// meant for the composer can't run a command. Escape declines.
struct DecisionBar: View {
    let decision: PendingDecision
    let onAnswer: (JSONValue) -> Void
    @State private var feedback = ""
    @State private var askingFeedback = false

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Image(systemName: "hand.raised.fill").foregroundStyle(riskColor)
                Text("\(DecisionText.verb(decision.tool)) ").fontWeight(.semibold)
                    + Text(decision.label).font(.system(.body, design: .monospaced))
                Spacer()
                Text(DecisionText.risk(decision.risk)).font(.caption.weight(.semibold))
                    .padding(.horizontal, 8).padding(.vertical, 3)
                    .background(riskColor.opacity(0.15), in: Capsule())
            }
            if let preview = decision.preview, !preview.isEmpty {
                ScrollView([.vertical, .horizontal]) {
                    DiffText(text: preview).padding(8)
                }
                .frame(maxHeight: 240)
                .background(.background.opacity(0.6), in: RoundedRectangle(cornerRadius: 6))
            }
            if askingFeedback {
                HStack {
                    TextField("What should it do instead?", text: $feedback).textFieldStyle(.roundedBorder)
                        .onSubmit(sendFeedback)
                    Button("Send", action: sendFeedback).disabled(feedback.isEmpty)
                    Button("Cancel") { askingFeedback = false }
                }
            } else {
                HStack {
                    ForEach(DecisionText.buttons(for: decision.choices), id: \.answer) { choice in
                        button(for: choice)
                    }
                }
            }
        }
        .padding(14)
        .background(riskColor.opacity(0.06))
        .overlay(alignment: .top) { Rectangle().fill(riskColor.opacity(0.5)).frame(height: 2) }
        .id(decision.decisionId)
    }

    @ViewBuilder
    private func button(for choice: DecisionText.Choice) -> some View {
        switch choice.answer {
        case "no":
            Button(choice.title) { onAnswer(.string("no")) }.keyboardShortcut(.cancelAction)
        case "feedback":
            Button(choice.title) { askingFeedback = true }
        case "yes":
            Button(choice.title) { onAnswer(.string("yes")) }
                .buttonStyle(.borderedProminent)
                .help("Allow once (⌘Return)")
        default:
            Button(choice.title) { onAnswer(.string(choice.answer)) }
        }
    }

    private func sendFeedback() {
        guard !feedback.isEmpty else { return }
        onAnswer(.object(["feedback": .string(feedback)]))
    }

    private var riskColor: Color {
        switch decision.risk {
        case .safe: .blue
        case .write: .orange
        default: .red
        }
    }
}

/// The words on the decision bar. Kept apart from the view so they read as one list.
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

    static func verb(_ tool: String) -> String {
        switch tool {
        case "edit_file": "Edit"
        case "write_file": "Write"
        case "run_command": "Run"
        case "plan": "Approve plan"
        default: tool
        }
    }

    static func risk(_ risk: Risk) -> String {
        switch risk {
        case .safe: "Read only"
        case .write: "Changes files"
        default: "Runs commands"
        }
    }
}

/// A unified diff with added and removed lines tinted; any other preview is shown as plain monospaced text.
struct DiffText: View {
    let text: String

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(text.split(separator: "\n", omittingEmptySubsequences: false).enumerated()), id: \.offset) {
                _, line in
                Text(line.isEmpty ? " " : String(line))
                    .font(.system(.callout, design: .monospaced))
                    .foregroundStyle(color(for: line))
                    .textSelection(.enabled)
                    .fixedSize(horizontal: true, vertical: false)
            }
        }
    }

    private func color(for line: Substring) -> Color {
        if line.hasPrefix("+++") || line.hasPrefix("---") { return .secondary }
        if line.hasPrefix("+") { return .green }
        if line.hasPrefix("-") { return .red }
        if line.hasPrefix("@@") { return .purple }
        return .primary
    }
}
