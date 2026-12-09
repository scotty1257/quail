import QuailProtocol
import QuailStore
import SwiftUI

/// An open conversation: the transcript, any decision the engine is waiting on, the composer and the status line.
struct ConversationView: View {
    let model: SessionModel

    var body: some View {
        VStack(spacing: 0) {
            TranscriptView(blocks: model.transcript.blocks, gap: model.transcript.gapDetected)
            Divider()
            ForEach(Array(model.banners.enumerated()), id: \.offset) { index, text in
                BannerView(text: text) { model.dismissBanner(at: index) }
            }
            if let decision = model.pendingDecision {
                DecisionBar(decision: decision) { answer in
                    Task { await model.answer(decision, with: answer) }
                }
            }
            ComposerView(model: model)
            StatusLine(model: model)
        }
    }
}

struct TranscriptView: View {
    let blocks: [Block]
    let gap: Bool

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 14) {
                    if blocks.isEmpty {
                        Text("Ask something, or describe a change to make.")
                            .foregroundStyle(.secondary)
                            .padding(.top, 40)
                            .frame(maxWidth: .infinity)
                    }
                    if gap {
                        Label("Some of this conversation may be missing.", systemImage: "exclamationmark.triangle")
                            .foregroundStyle(.orange)
                    }
                    ForEach(blocks) { block in
                        BlockRow(block: block).id(block.id)
                    }
                    Color.clear.frame(height: 1).id("bottom")
                }
                .padding(.horizontal, 24)
                .padding(.vertical, 16)
                .frame(maxWidth: 820, alignment: .leading)
                .frame(maxWidth: .infinity)
            }
            .onChange(of: scrollKey) { proxy.scrollTo("bottom", anchor: .bottom) }
        }
    }

    /// Changes whenever the bottom of the transcript grows: a new block or more streamed text.
    private var scrollKey: String {
        guard let last = blocks.last else { return "" }
        if case .assistant(let text, _, _) = last.kind { return "\(blocks.count):\(text.count)" }
        if case .thinking(let text, _) = last.kind { return "\(blocks.count):\(text.count)" }
        return "\(blocks.count):\(last.id)"
    }
}

struct BlockRow: View {
    let block: Block

    var body: some View {
        switch block.kind {
        case .user(let text):
            Text(text)
                .textSelection(.enabled)
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color.accentColor.opacity(0.12), in: RoundedRectangle(cornerRadius: 10))
        case .assistant(let text, let streaming, _):
            if !text.isEmpty || streaming {
                Text(markdown(text) + (streaming ? AttributedString(" ▍") : AttributedString()))
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        case .thinking(let text, let streaming):
            DisclosureGroup(streaming ? "Thinking…" : "Thought") {
                Text(text).font(.callout).foregroundStyle(.secondary).textSelection(.enabled)
            }
            .foregroundStyle(.secondary)
        case .tool(_, let name, let label, let risk, let state, let progress, let ms, let summary):
            ToolRow(
                name: name, label: label, risk: risk, state: state, progress: progress, ms: ms, summary: summary)
        case .plan(let steps):
            VStack(alignment: .leading, spacing: 4) {
                Text("Plan").font(.headline)
                ForEach(Array(steps.enumerated()), id: \.offset) { _, step in
                    Label(step.text, systemImage: planSymbol(step.status))
                }
            }
            .padding(10)
            .background(.quaternary.opacity(0.5), in: RoundedRectangle(cornerRadius: 8))
        case .notice(let text, _):
            Label(text, systemImage: "info.circle").font(.callout).foregroundStyle(.secondary)
        case .compaction(let state, let before):
            Label(
                state == .running
                    ? "Compacting the conversation…"
                    : "Compacted the conversation\(before.map { " (\($0) messages)" } ?? "").",
                systemImage: "arrow.down.right.and.arrow.up.left"
            )
            .font(.callout).foregroundStyle(.secondary)
        case .escalation(let from, let to, let reason):
            Label("Moved from \(from) to \(to): \(reason)", systemImage: "arrow.up.circle")
                .font(.callout).foregroundStyle(.secondary)
        case .approval(_, let tool, let label, _, _, _, let answer):
            Label(
                "\(tool) \(label): \(answerText(answer))",
                systemImage: answer == nil ? "hand.raised" : (answer == "no" ? "xmark.circle" : "checkmark.circle")
            )
            .font(.callout).foregroundStyle(.secondary)
        }
    }

    private func markdown(_ text: String) -> AttributedString {
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        return (try? AttributedString(markdown: text, options: options)) ?? AttributedString(text)
    }

    private func planSymbol(_ status: PlanStatus) -> String {
        switch status {
        case .done: "checkmark.circle.fill"
        case .inProgress: "circle.lefthalf.filled"
        case .pending: "circle"
        }
    }

    private func answerText(_ answer: String?) -> String {
        switch answer {
        case nil: "waiting for you"
        case "yes": "allowed once"
        case "always": "allowed for this session"
        case "project": "allowed in this project"
        case "no": "declined"
        case "feedback": "declined with feedback"
        case let other?: other
        }
    }
}

struct ToolRow: View {
    let name: String
    let label: String
    let risk: Risk?
    let state: ToolState
    let progress: String?
    let ms: Double?
    let summary: String?

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Group {
                switch state {
                case .running: ProgressView().controlSize(.small)
                case .done: Image(systemName: "checkmark").foregroundStyle(.green)
                case .error: Image(systemName: "xmark").foregroundStyle(.red)
                }
            }
            .frame(width: 16)
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(name).fontWeight(.semibold)
                    Text(label).font(.system(.body, design: .monospaced)).lineLimit(1).truncationMode(.middle)
                }
                if let line = state == .running ? progress : summary, !line.isEmpty {
                    Text(line).font(.callout).foregroundStyle(.secondary).lineLimit(2)
                }
            }
            Spacer()
            if let ms { Text(seconds(ms)).font(.caption).foregroundStyle(.tertiary) }
        }
        .padding(.vertical, 6)
        .padding(.horizontal, 10)
        .background(.quaternary.opacity(0.4), in: RoundedRectangle(cornerRadius: 8))
    }

    private func seconds(_ ms: Double) -> String {
        ms < 1000 ? "\(Int(ms)) ms" : String(format: "%.1f s", ms / 1000)
    }
}

struct BannerView: View {
    let text: String
    let onDismiss: () -> Void

    var body: some View {
        HStack(alignment: .top) {
            Image(systemName: "exclamationmark.circle").foregroundStyle(.orange)
            Text(text).font(.callout).textSelection(.enabled)
            Spacer()
            Button(action: onDismiss) { Image(systemName: "xmark") }.buttonStyle(.borderless)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .background(.orange.opacity(0.08))
    }
}
