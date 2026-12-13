import QuailProtocol
import QuailStore
import SwiftUI

/// An open conversation: the transcript, with any warning, the decision the engine is waiting on and the composer
/// floating over its end on one column.
struct ConversationView: View {
    let model: SessionModel

    var body: some View {
        TranscriptView(model: model)
            .safeAreaInset(edge: .bottom, spacing: 0) {
                VStack(spacing: 10) {
                    ForEach(Array(model.banners.enumerated()), id: \.offset) { index, text in
                        BannerView(text: text) { model.dismissBanner(at: index) }
                    }
                    if let decision = model.pendingDecision {
                        DecisionCard(decision: decision) { answer in
                            Task { await model.answer(decision, with: answer) }
                        }
                        .transition(.move(edge: .bottom).combined(with: .opacity))
                    }
                    ComposerView(model: model)
                }
                .frame(maxWidth: Theme.readingWidth)
                .padding(.horizontal, Theme.columnPadding - 8)
                .padding(.bottom, 14)
                .padding(.top, 6)
                .frame(maxWidth: .infinity)
                .animation(.snappy(duration: 0.25), value: model.pendingDecision?.decisionId)
            }
    }
}

/// The transcript. It follows new output while the user is at the end, and offers a way back down when they have
/// scrolled up to reread.
struct TranscriptView: View {
    let model: SessionModel
    @State private var atEnd = true

    var body: some View {
        let rows = model.layout.rows(model.transcript, pendingId: model.pendingDecision?.decisionId)
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 16) {
                    if model.transcript.gapDetected {
                        EventLine(text: "Some of this conversation may be missing.", systemImage: "exclamationmark.triangle")
                            .foregroundStyle(.orange)
                    }
                    ForEach(rows) { row in
                        RowView(row: row, expired: model.expiredDecisions).id(row.id)
                    }
                    Color.clear.frame(height: 1).id("end")
                }
                .padding(.horizontal, Theme.columnPadding)
                .padding(.top, 20)
                .padding(.bottom, 12)
                .frame(maxWidth: Theme.readingWidth + Theme.columnPadding * 2)
                .frame(maxWidth: .infinity)
            }
            .defaultScrollAnchor(.bottom)
            .onScrollGeometryChange(for: Bool.self) { geometry in
                ScrollFollow.isAtEnd(visibleMaxY: geometry.visibleRect.maxY, contentHeight: geometry.contentSize.height)
            } action: { _, now in
                atEnd = now
            }
            .onChange(of: followKey) {
                guard atEnd else { return }
                proxy.scrollTo("end", anchor: .bottom)
            }
            .overlay {
                if model.transcript.blocks.isEmpty {
                    EmptyConversationView(model: model)
                }
            }
            .overlay(alignment: .bottom) {
                if !atEnd {
                    Button {
                        withAnimation(.snappy) { proxy.scrollTo("end", anchor: .bottom) }
                    } label: {
                        Label("Jump to latest", systemImage: "arrow.down")
                    }
                    .buttonStyle(.glass)
                    .padding(.bottom, 12)
                    .transition(.opacity.combined(with: .scale(scale: 0.9)))
                }
            }
            .animation(.snappy(duration: 0.2), value: atEnd)
        }
    }

    /// Changes whenever the end of the transcript grows: a new block, more streamed text or a tool's progress.
    private var followKey: String {
        let blocks = model.transcript.blocks
        guard let last = blocks.last else { return "" }
        switch last.kind {
        case .assistant(let text, _, _), .thinking(let text, _): return "\(blocks.count):\(text.count)"
        case .tool(_, _, _, _, let state, let progress, _, _): return "\(blocks.count):\(state):\(progress ?? "")"
        default: return "\(blocks.count):\(last.id)"
        }
    }
}

/// What a new conversation shows before its first message: where it is and a few ways to start.
struct EmptyConversationView: View {
    let model: SessionModel

    var body: some View {
        VStack(spacing: 14) {
            Image(systemName: EmptyConversation.symbol(mode: model.mode))
                .font(.system(size: 34, weight: .light))
                .foregroundStyle(.secondary)
            Text(EmptyConversation.title(mode: model.mode, folder: model.folderName))
                .font(.title2.weight(.semibold))
            Text(EmptyConversation.detail(mode: model.mode))
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 420)
            VStack(spacing: 6) {
                ForEach(EmptyConversation.suggestions(mode: model.mode), id: \.self) { suggestion in
                    Button {
                        model.draft = suggestion
                    } label: {
                        HStack {
                            Text(suggestion)
                            Spacer()
                            Image(systemName: "arrow.up.left").foregroundStyle(.tertiary)
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .frame(width: 340)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(SuggestionButtonStyle())
                    .help("Put this in the message box")
                }
            }
            .padding(.top, 6)
        }
        .padding(.bottom, 120)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

private struct SuggestionButtonStyle: ButtonStyle {
    @State private var hovering = false

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(
                RoundedRectangle(cornerRadius: 8)
                    .fill(.quaternary.opacity(configuration.isPressed ? 1 : hovering ? 0.7 : 0.35)))
            .onHover { hovering = $0 }
    }
}

/// The words of the empty conversation, per mode.
enum EmptyConversation {
    static func symbol(mode: String) -> String {
        switch mode {
        case "chat": "bubble.left.and.bubble.right"
        case "ask": "globe"
        default: "hammer"
        }
    }

    static func title(mode: String, folder: String) -> String {
        switch mode {
        case "chat": "New chat"
        case "ask": "Ask anything"
        default: "Working in \(folder)"
        }
    }

    static func detail(mode: String) -> String {
        switch mode {
        case "chat": "A general assistant, running on this Mac."
        case "ask": "Answers from the web, with sources."
        default: "Quail reads files freely and asks before it edits one or runs a command."
        }
    }

    /// Starting points that suit a small local model: specific, and answerable from the folder or the web.
    static func suggestions(mode: String) -> [String] {
        switch mode {
        case "chat": ["Help me plan my week", "Explain a concept in simple terms", "Draft a short, friendly email"]
        case "ask": ["What changed in the latest Swift release?", "Compare two options for me", "Summarise a web page"]
        default: ["Explain how this project is laid out", "Review my uncommitted changes", "Find and fix a failing test"]
        }
    }
}

/// One transcript row.
private struct RowView: View {
    let row: TranscriptRow
    let expired: Set<String>

    var body: some View {
        switch row {
        case .activity(_, let items):
            ActivityGroup(items: items)
        case .block(let block):
            BlockRow(block: block, expired: expired)
        }
    }
}

struct BlockRow: View {
    let block: Block
    var expired: Set<String> = []

    var body: some View {
        switch block.kind {
        case .user(let text):
            UserMessage(text: text)
        case .assistant(let text, let streaming, _):
            MarkdownText(text: text, streaming: streaming)
                .frame(maxWidth: .infinity, alignment: .leading)
        case .thinking(let text, let streaming):
            ThinkingRow(text: text, streaming: streaming)
        case .tool:
            ActivityGroup(items: [ToolItem(block: block, approval: nil)])
        case .plan(let steps):
            PlanCard(steps: steps)
        case .notice(let text, _):
            EventLine(text: text, systemImage: "info.circle")
        case .compaction(let state, let before):
            EventLine(
                text: CompactionText.line(state: state, before: before),
                systemImage: "arrow.down.right.and.arrow.up.left")
        case .escalation(let from, let to, let reason):
            EventLine(text: "Moved from \(from) to \(to): \(reason)", systemImage: "arrow.up.circle")
        case .approval(let decisionId, let tool, let label, _, _, _, let answer):
            let timedOut = expired.contains(decisionId)
            EventLine(
                text: ToolText.approvalLine(tool: tool, label: label, answer: answer, expired: timedOut),
                systemImage: timedOut
                    ? "clock.badge.xmark"
                    : answer == nil
                        ? "hand.raised" : (answer == "no" || answer == "feedback" ? "xmark.circle" : "checkmark.circle"))
        }
    }
}

/// The user's words, as a bubble on the trailing side, so a long conversation scans as question and answer.
private struct UserMessage: View {
    let text: String

    var body: some View {
        HStack {
            Spacer(minLength: 80)
            Text(text)
                .textSelection(.enabled)
                .padding(.horizontal, 14)
                .padding(.vertical, 9)
                .background(Color.accentColor.opacity(0.18), in: RoundedRectangle(cornerRadius: 16))
        }
        .padding(.top, 8)
    }
}

/// The model's reasoning: one quiet line that opens to the text.
private struct ThinkingRow: View {
    let text: String
    let streaming: Bool
    @State private var open = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button {
                withAnimation(.snappy(duration: 0.2)) { open.toggle() }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "sparkles")
                    Text(streaming ? "Thinking…" : "Thought")
                    Image(systemName: "chevron.right")
                        .font(.caption2.weight(.semibold))
                        .rotationEffect(.degrees(open ? 90 : 0))
                }
                .font(.callout)
                .foregroundStyle(.secondary)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .symbolEffect(.pulse, isActive: streaming)
            if open {
                Text(text)
                    .font(.callout)
                    .foregroundStyle(.secondary)
                    .textSelection(.enabled)
                    .padding(.leading, 12)
                    .overlay(alignment: .leading) {
                        Rectangle().fill(.quaternary).frame(width: 2)
                    }
            }
        }
    }
}

/// A run of tool calls: one line each in a single quiet card, so a turn's work reads as one step of the answer.
struct ActivityGroup: View {
    let items: [ToolItem]

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                if index > 0 { Divider().padding(.leading, 38) }
                ToolLine(item: item)
            }
        }
        .background(.quaternary.opacity(0.35), in: RoundedRectangle(cornerRadius: Theme.cardRadius))
        .overlay(RoundedRectangle(cornerRadius: Theme.cardRadius).strokeBorder(.quaternary.opacity(0.6)))
    }
}

/// One tool call: what it did, to what, and how it ended.
struct ToolLine: View {
    let item: ToolItem

    var body: some View {
        if case .tool(_, let name, let label, _, let state, let progress, let ms, let summary) = item.block.kind {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                Image(systemName: ToolText.symbol(name))
                    .foregroundStyle(state == .error ? AnyShapeStyle(.red) : AnyShapeStyle(.secondary))
                    .frame(width: 18)
                VStack(alignment: .leading, spacing: 2) {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(ToolText.verb(name)).fontWeight(.medium)
                        Text(label)
                            .font(.system(.callout, design: .monospaced))
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                    if let line = state == .running ? progress : summary, !line.isEmpty,
                        ToolText.diffStat(line) == nil
                    {
                        Text(line)
                            .font(.caption)
                            .foregroundStyle(state == .error ? AnyShapeStyle(.red) : AnyShapeStyle(.secondary))
                            .lineLimit(2)
                    }
                }
                .layoutPriority(1)
                Spacer(minLength: 8)
                trailing(state: state, ms: ms, summary: summary)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .help(item.approval.map { "You \(ToolText.answer($0)) this." } ?? "")
        }
    }

    @ViewBuilder
    private func trailing(state: ToolState, ms: Double?, summary: String?) -> some View {
        HStack(spacing: 8) {
            if let approval = item.approval {
                Image(systemName: "checkmark.shield")
                    .font(.caption)
                    .foregroundStyle(.tertiary)
                    .accessibilityLabel(ToolText.answer(approval))
            }
            if let stat = summary.flatMap(ToolText.diffStat) {
                HStack(spacing: 4) {
                    Text("+\(stat.added)").foregroundStyle(.green)
                    Text("−\(stat.removed)").foregroundStyle(.red)
                }
                .font(.caption.monospacedDigit().weight(.medium))
            }
            switch state {
            case .running:
                ProgressView().controlSize(.mini)
            case .done:
                if let ms { Text(Self.duration(ms)).font(.caption.monospacedDigit()).foregroundStyle(.tertiary) }
            case .error:
                Image(systemName: "xmark.circle.fill").foregroundStyle(.red).font(.caption)
            }
        }
    }

    static func duration(_ ms: Double) -> String {
        ms < 1000 ? "\(Int(ms)) ms" : String(format: "%.1f s", ms / 1000)
    }
}

/// The model's plan, with how far it has got.
private struct PlanCard: View {
    let steps: [PlanStepModel]

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Label("Plan", systemImage: "checklist").font(.headline)
                Spacer()
                Text("\(steps.filter { $0.status == .done }.count) of \(steps.count) done")
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(.secondary)
            }
            ForEach(Array(steps.enumerated()), id: \.offset) { _, step in
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Image(systemName: symbol(step.status)).foregroundStyle(tint(step.status))
                    Text(step.text)
                        .foregroundStyle(step.status == .done ? .secondary : .primary)
                        .strikethrough(step.status == .done, color: .secondary)
                }
            }
        }
        .padding(14)
        .background(.quaternary.opacity(0.35), in: RoundedRectangle(cornerRadius: Theme.cardRadius))
        .overlay(RoundedRectangle(cornerRadius: Theme.cardRadius).strokeBorder(.quaternary.opacity(0.6)))
    }

    private func symbol(_ status: PlanStatus) -> String {
        switch status {
        case .done: "checkmark.circle.fill"
        case .inProgress: "circle.dotted.circle"
        case .pending: "circle"
        }
    }

    private func tint(_ status: PlanStatus) -> Color {
        switch status {
        case .done: .green
        case .inProgress: .accentColor
        case .pending: .secondary
        }
    }
}

/// The line for a compaction. `before` is the share of the usable context in use when the summary started (0.867, or
/// above 1 for a context that overflowed), so it is said as a percentage, as the terminal says it; it was once printed
/// as a count of messages.
enum CompactionText {
    static func line(state: CompactionState, before: Double?) -> String {
        guard state == .done else { return "Compacting the conversation…" }
        guard let before, before.isFinite, before > 0 else { return "Compacted the conversation" }
        return "Compacted the conversation: the context was \(Int((before * 100).rounded()))% full"
    }
}

/// Something that happened to the conversation rather than in it: a notice, a compaction, a declined request.
struct EventLine: View {
    let text: String
    let systemImage: String

    var body: some View {
        Label(text, systemImage: systemImage)
            .font(.callout)
            .foregroundStyle(.secondary)
            .textSelection(.enabled)
    }
}

struct BannerView: View {
    let text: String
    let onDismiss: () -> Void

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange)
            Text(text).font(.callout).textSelection(.enabled)
            Spacer()
            Button(action: onDismiss) {
                Image(systemName: "xmark").font(.caption.weight(.semibold))
            }
            .buttonStyle(.borderless)
            .help("Dismiss")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .glassEffect(.regular.tint(.orange.opacity(0.15)), in: RoundedRectangle(cornerRadius: Theme.cardRadius))
    }
}
