import AppKit
import SwiftUI

/// A reply drawn as Markdown blocks. While the reply streams, a cursor follows its last text, and a code block that
/// is still open draws as code so far.
struct MarkdownText: View {
    let text: String
    let streaming: Bool

    var body: some View {
        // A streaming reply changes each token, so caching it would only churn the cache.
        let blocks = streaming ? Markdown.blocks(text) : MarkdownCache.shared.blocks(text)
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { index, block in
                BlockView(block: block, cursor: streaming && index == blocks.count - 1)
            }
            if streaming && !endsWithParagraph(blocks) {
                Text("▍").foregroundStyle(.secondary)
            }
        }
    }

    private func endsWithParagraph(_ blocks: [MarkdownBlock]) -> Bool {
        if case .paragraph? = blocks.last { return true }
        return false
    }
}

/// One block. `cursor` is set on the last block of a streaming reply; it only changes a paragraph's text.
private struct BlockView: View {
    let block: MarkdownBlock
    let cursor: Bool

    var body: some View {
        switch block {
        case .paragraph(let text):
            selectable(cursor ? text + " ▍" : text).lineSpacing(3)
        case .heading(let level, let text):
            selectable(text).font(headingFont(level)).bold().padding(.top, 4)
        case .code(let language, let text, _):
            CodeBlockView(language: language, text: text)
        case .bullets(let items):
            VStack(alignment: .leading, spacing: 6) {
                ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                    HStack(alignment: .firstTextBaseline) {
                        Text("•").foregroundStyle(.secondary)
                        selectable(item).lineSpacing(2)
                    }
                }
            }
        case .numbered(let start, let items):
            VStack(alignment: .leading, spacing: 6) {
                ForEach(Array(items.enumerated()), id: \.offset) { index, item in
                    HStack(alignment: .firstTextBaseline) {
                        Text("\(start + index).").monospacedDigit().foregroundStyle(.secondary)
                        selectable(item)
                    }
                }
            }
        case .quote(let text):
            HStack(alignment: .top, spacing: 8) {
                RoundedRectangle(cornerRadius: 1.5).fill(Color.accentColor.opacity(0.5)).frame(width: 3)
                selectable(text).foregroundStyle(.secondary)
            }
        case .rule:
            Divider()
        }
    }

    private func selectable(_ text: String) -> some View {
        Text(inline(text)).textSelection(.enabled)
    }

    /// Bold, links and code spans are parsed; line breaks and spacing are kept as written.
    private func inline(_ text: String) -> AttributedString {
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        return (try? AttributedString(markdown: text, options: options)) ?? AttributedString(text)
    }

    private func headingFont(_ level: Int) -> Font {
        switch level {
        case 1: .title2
        case 2: .title3
        default: .headline
        }
    }
}

/// A fenced code block: its language, a Copy button and the code, which scrolls sideways rather than wrapping.
struct CodeBlockView: View {
    let language: String?
    let text: String
    @State private var copied = false
    @State private var hovering = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text(language ?? "code").font(.caption.weight(.medium)).foregroundStyle(.secondary)
                Spacer()
                Button(action: copy) {
                    Label(copied ? "Copied" : "Copy", systemImage: copied ? "checkmark" : "doc.on.doc")
                        .contentTransition(.symbolEffect(.replace))
                }
                .buttonStyle(.borderless)
                .font(.caption)
                .opacity(hovering || copied ? 1 : 0.5)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .background(.quaternary.opacity(0.4))
            ScrollView(.horizontal) {
                Text(text)
                    .font(.system(.callout, design: .monospaced))
                    .textSelection(.enabled)
                    .fixedSize()
                    .padding(12)
            }
            .scrollIndicators(.automatic)
        }
        .background(.quaternary.opacity(0.3))
        .clipShape(RoundedRectangle(cornerRadius: Theme.cardRadius))
        .overlay(RoundedRectangle(cornerRadius: Theme.cardRadius).strokeBorder(.quaternary.opacity(0.6)))
        .onHover { hovering = $0 }
    }

    private func copy() {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        copied = true
        Task {
            try? await Task.sleep(for: .seconds(1.5))
            copied = false
        }
    }
}
