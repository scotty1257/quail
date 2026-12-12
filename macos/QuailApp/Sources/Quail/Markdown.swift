/// One block of a reply, as drawn by `MarkdownText`.
enum MarkdownBlock: Equatable {
    case paragraph(String)
    case heading(level: Int, text: String)
    case code(language: String?, text: String, closed: Bool)
    case bullets([String])
    case numbered(start: Int, items: [String])
    case quote(String)
    case rule
}

/// Parses the Markdown that small models write in replies. It covers the subset they use: headings, fenced code,
/// lists, quotes and rules. Inline syntax stays in the block text for AttributedString to draw.
enum Markdown {
    /// Splits text into blocks. Pure, total, never traps. Inline syntax (**bold**, `code`, links) stays in the strings.
    static func blocks(_ text: String) -> [MarkdownBlock] {
        // Character.isNewline treats "\r\n" as one newline, so Windows line endings split like "\n".
        let lines = text.split(omittingEmptySubsequences: false, whereSeparator: { $0.isNewline }).map(String.init)
        var blocks: [MarkdownBlock] = []
        var index = 0
        while index < lines.count {
            switch classify(lines[index]) {
            case .blank:
                index += 1
            case .fence(let language):
                let fence = fenceBody(lines, from: index + 1)
                blocks.append(.code(language: language, text: fence.text, closed: fence.closed))
                index = fence.next
            case .heading(let level, let title):
                blocks.append(.heading(level: level, text: title))
                index += 1
            case .rule:
                blocks.append(.rule)
                index += 1
            case .bullet:
                let (items, next) = listItems(lines, from: index, item: bulletText)
                blocks.append(.bullets(items))
                index = next
            case .numbered(let start, _):
                let (items, next) = listItems(lines, from: index, item: numberedText)
                blocks.append(.numbered(start: start, items: items))
                index = next
            case .quote:
                let (quoted, next) = collect(lines, from: index, quoteText)
                blocks.append(.quote(quoted.joined(separator: "\n")))
                index = next
            case .text, .indented:
                let (paragraph, next) = collect(lines, from: index, paragraphText)
                blocks.append(.paragraph(paragraph.joined(separator: "\n")))
                index = next
            }
        }
        return blocks
    }

    /// One line, classified by the block it can start. Text is already trimmed.
    private enum LineKind: Equatable {
        case blank
        case fence(language: String?)
        case heading(level: Int, text: String)
        case rule
        case bullet(String)
        case numbered(start: Int, text: String)
        case quote(String)
        /// Indented two or more spaces: a continuation of the list item or paragraph above it.
        case indented(String)
        case text(String)
    }

    private static func classify(_ line: String) -> LineKind {
        let indent = line.prefix(while: { $0 == " " }).count
        let text = trimmed(line)
        if text.isEmpty { return .blank }
        // Fences may be indented up to three spaces; a deeper fence is a list continuation.
        if indent <= 3, text.hasPrefix("```") { return .fence(language: languageAfterFence(text)) }
        if indent >= 2 { return .indented(text) }
        if isRule(text) { return .rule }
        if let heading = headingKind(text) { return heading }
        if text.hasPrefix("- ") || text.hasPrefix("* ") || text.hasPrefix("+ ") {
            return .bullet(trimmed(String(text.dropFirst(2))))
        }
        if let numbered = numberedKind(text) { return numbered }
        if text.hasPrefix(">") { return .quote(trimmed(String(text.dropFirst()))) }
        return .text(text)
    }

    private static func trimmed(_ text: String) -> String {
        var rest = Substring(text)
        while let first = rest.first, first.isWhitespace { rest.removeFirst() }
        while let last = rest.last, last.isWhitespace { rest.removeLast() }
        return String(rest)
    }

    private static func languageAfterFence(_ text: String) -> String? {
        let language = trimmed(String(text.dropFirst(3)))
        return language.isEmpty ? nil : language
    }

    private static func headingKind(_ text: String) -> LineKind? {
        let level = text.prefix(while: { $0 == "#" }).count
        guard (1...6).contains(level) else { return nil }
        let rest = text.dropFirst(level)
        guard rest.isEmpty || rest.first == " " else { return nil }
        return .heading(level: level, text: trimmed(String(rest)))
    }

    /// Three or more of one of `-`, `*` or `_`, spaces allowed between them. Checked before lists, so `* * *` is a rule.
    private static func isRule(_ text: String) -> Bool {
        let marks = text.filter { !$0.isWhitespace }
        guard marks.count >= 3, let mark = marks.first, "-*_".contains(mark) else { return false }
        return marks.allSatisfy { $0 == mark }
    }

    private static func numberedKind(_ text: String) -> LineKind? {
        // Nine digits at most, so the number always fits an Int.
        let digits = text.prefix(while: { $0.isASCII && $0.isNumber })
        guard (1...9).contains(digits.count), let number = Int(digits) else { return nil }
        let rest = text.dropFirst(digits.count)
        guard let marker = rest.first, marker == "." || marker == ")" else { return nil }
        let after = rest.dropFirst()
        guard after.isEmpty || after.first == " " else { return nil }
        return .numbered(start: number, text: trimmed(String(after)))
    }

    /// The lines of an open fence up to its closing ``` line. An unclosed fence keeps the lines so far, without the
    /// blank lines a streamed reply ends with.
    private static func fenceBody(_ lines: [String], from start: Int) -> (text: String, closed: Bool, next: Int) {
        var body: [String] = []
        var index = start
        while index < lines.count {
            if trimmed(lines[index]) == "```" {
                return (body.joined(separator: "\n"), true, index + 1)
            }
            body.append(lines[index])
            index += 1
        }
        while let last = body.last, trimmed(last).isEmpty { body.removeLast() }
        return (body.joined(separator: "\n"), false, index)
    }

    /// Items of one list kind from `start`. Indented lines join the item above them; any other line ends the list.
    private static func listItems(
        _ lines: [String], from start: Int, item: (LineKind) -> String?
    ) -> (items: [String], next: Int) {
        var items: [String] = []
        var index = start
        while index < lines.count {
            let kind = classify(lines[index])
            if case .indented(let text) = kind, !items.isEmpty {
                items[items.count - 1] += "\n" + text
            } else if let text = item(kind) {
                items.append(text)
            } else {
                break
            }
            index += 1
        }
        return (items, index)
    }

    /// The texts of the consecutive lines from `start` that `take` accepts.
    private static func collect(
        _ lines: [String], from start: Int, _ take: (LineKind) -> String?
    ) -> (texts: [String], next: Int) {
        var texts: [String] = []
        var index = start
        while index < lines.count, let text = take(classify(lines[index])) {
            texts.append(text)
            index += 1
        }
        return (texts, index)
    }

    private static func bulletText(_ kind: LineKind) -> String? {
        if case .bullet(let text) = kind { return text }
        return nil
    }

    private static func numberedText(_ kind: LineKind) -> String? {
        if case .numbered(_, let text) = kind { return text }
        return nil
    }

    private static func quoteText(_ kind: LineKind) -> String? {
        if case .quote(let text) = kind { return text }
        return nil
    }

    private static func paragraphText(_ kind: LineKind) -> String? {
        switch kind {
        case .text(let text), .indented(let text): return text
        default: return nil
        }
    }
}

/// Parsed replies by their text, so a finished reply is parsed once rather than each time its view is drawn. Only the
/// streaming reply's text changes, so per token only that one is parsed again. Holds at most `limit` replies, dropping
/// the least recently used.
@MainActor
final class MarkdownCache {
    static let shared = MarkdownCache(limit: 400)

    private let limit: Int
    private var entries: [String: [MarkdownBlock]] = [:]
    private var order: [String] = []
    /// How many texts were parsed, for tests.
    private(set) var parsed = 0

    init(limit: Int) {
        self.limit = limit
    }

    func blocks(_ text: String) -> [MarkdownBlock] {
        if let hit = entries[text] {
            if let at = order.firstIndex(of: text) { order.remove(at: at) }
            order.append(text)
            return hit
        }
        let blocks = Markdown.blocks(text)
        parsed += 1
        entries[text] = blocks
        order.append(text)
        if order.count > limit { entries[order.removeFirst()] = nil }
        return blocks
    }
}
