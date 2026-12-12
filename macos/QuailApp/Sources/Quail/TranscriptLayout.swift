import Foundation
import QuailProtocol
import QuailStore

/// One row the transcript draws. Blocks map to rows one to one, except tool calls: a run of consecutive tool calls
/// is drawn as one activity group, and an approval that was answered is folded into the tool call it allowed, so the
/// transcript says "Edit hello.py · allowed once" once rather than twice.
enum TranscriptRow: Identifiable, Equatable {
    case block(Block)
    case activity(id: String, items: [ToolItem])

    var id: String {
        switch self {
        case .block(let block): block.id
        case .activity(let id, _): id
        }
    }
}

/// A tool call in an activity group, with the answer the user gave if it needed approval.
struct ToolItem: Identifiable, Equatable {
    let block: Block
    let approval: String?

    var id: String { block.id }
}

enum TranscriptLayout {
    /// The rows for `blocks`. The approval with `pendingId` is left out: the decision card under the transcript
    /// shows it, and drawing it twice makes the user look for which one to answer.
    static func rows(_ blocks: [Block], pendingId: String? = nil) -> [TranscriptRow] {
        let folded = foldedApprovals(blocks)
        var rows: [TranscriptRow] = []
        var group: [ToolItem] = []

        func flush() {
            guard let first = group.first else { return }
            rows.append(.activity(id: "activity:\(first.id)", items: group))
            group = []
        }

        for (index, block) in blocks.enumerated() {
            switch block.kind {
            case .tool:
                group.append(ToolItem(block: block, approval: folded.answers[index]))
            case .approval(let decisionId, _, _, _, _, _, _):
                // A folded approval shows on its tool row; a pending one shows in the decision card.
                if folded.hidden.contains(index) || decisionId == pendingId { continue }
                flush()
                rows.append(.block(block))
            case .assistant(let text, let streaming, _) where text.isEmpty && !streaming:
                // A reply that only called tools has no text; an empty row would break the activity group.
                continue
            default:
                flush()
                rows.append(.block(block))
            }
        }
        flush()
        return rows
    }

    /// Which approvals fold into a tool row: an answered approval followed, in the same turn, by a call to the same
    /// tool with the same label. `answers` is keyed by the tool block's index, `hidden` holds the approvals' indexes.
    private static func foldedApprovals(_ blocks: [Block]) -> (answers: [Int: String], hidden: Set<Int>) {
        var waiting: [String: (index: Int, answer: String)] = [:]
        var answers: [Int: String] = [:]
        var hidden = Set<Int>()
        for (index, block) in blocks.enumerated() {
            switch block.kind {
            case .approval(_, let tool, let label, _, _, _, let answer?):
                waiting["\(block.turnId)|\(tool)|\(label)"] = (index, answer)
            case .tool(_, let name, let label, _, _, _, _, _):
                guard let match = waiting.removeValue(forKey: "\(block.turnId)|\(name)|\(label)") else { continue }
                answers[index] = match.answer
                hidden.insert(match.index)
            default:
                continue
            }
        }
        return (answers, hidden)
    }
}

/// How a tool call reads in the transcript: an SF Symbol and a verb, so "edit_file hello.py" reads "Edit hello.py".
enum ToolText {
    static func symbol(_ name: String) -> String {
        switch name {
        case "read_file": "doc.text"
        case "edit_file": "pencil"
        case "write_file": "doc.badge.plus"
        case "run_command", "jobs": "terminal"
        case "grep", "code_nav": "magnifyingglass"
        case "list_dir": "folder"
        case "web_search": "globe"
        case "fetch_url": "arrow.down.doc"
        case "api_docs": "book"
        case "memory", "notes": "brain"
        case "plan", "todos", "exit_plan": "checklist"
        case "calculate": "function"
        case "weather": "cloud.sun"
        case "now": "clock"
        case "location", "places", "route": "map"
        default: "wrench.and.screwdriver"
        }
    }

    static func verb(_ name: String) -> String {
        switch name {
        case "read_file": "Read"
        case "edit_file": "Edit"
        case "write_file": "Write"
        case "run_command": "Run"
        case "grep": "Search"
        case "code_nav": "Look up"
        case "list_dir": "List"
        case "web_search": "Search the web"
        case "fetch_url": "Fetch"
        case "api_docs": "Docs"
        case "memory": "Memory"
        case "notes": "Notes"
        case "plan", "todos": "Plan"
        case "exit_plan": "Finish planning"
        case "calculate": "Calculate"
        default: name.replacingOccurrences(of: "_", with: " ").capitalizedFirst
        }
    }

    /// A tool's summary when it is a line count change ("+3 -1"), so the row can colour it as a diff stat.
    static func diffStat(_ summary: String) -> (added: Int, removed: Int)? {
        let parts = summary.split(separator: " ")
        guard parts.count == 2, parts[0].hasPrefix("+"), parts[1].hasPrefix("-"),
            let added = Int(parts[0].dropFirst()), let removed = Int(parts[1].dropFirst())
        else { return nil }
        return (added, removed)
    }

    /// A standalone approval row: what was asked and what became of it. An expired one says so, because the
    /// transcript records it as "no" and the user didn't say no.
    static func approvalLine(tool: String, label: String, answer: String?, expired: Bool) -> String {
        let action = "\(verb(tool)) \(label)"
        if expired { return "\(action): not answered in time, so Quail declined it" }
        return "\(action): \(answer.map(Self.answer) ?? "waiting for you")"
    }

    /// The answer to an approval in words, for the row it is folded into.
    static func answer(_ answer: String) -> String {
        switch answer {
        case "yes": "allowed once"
        case "always": "allowed for this session"
        case "project": "allowed in this project"
        case "no": "declined"
        case "feedback": "declined with feedback"
        default: answer
        }
    }
}

/// One line of an approval preview.
struct DiffRow: Equatable {
    enum Kind: Equatable {
        case added, removed, context
        /// The break between two hunks.
        case gap
        /// A line that isn't part of the diff, such as "… 12 more diff lines" or a plan's text.
        case note
    }

    let kind: Kind
    let number: String?
    let text: String
}

/// The engine's edit previews (src/tools/edit.ts `renderDiff`): a right-aligned line number, then "+", "-" or a space,
/// then the line, with "⋮" between hunks. A preview that isn't one (a plan, a command) comes back as notes.
/// Text with terminal escape sequences removed: colours (CSI), hyperlinks and titles (OSC) and other ESC sequences.
/// A preview or tool output can carry them from a command; drawn as text they are noise, and a hyperlink's target is
/// hidden from the reader.
enum PlainText {
    private static let escapes = try! NSRegularExpression(
        pattern: "\u{1b}\\[[0-?]*[ -/]*[@-~]|\u{1b}\\][^\u{07}\u{1b}]*(?:\u{07}|\u{1b}\\\\)|\u{1b}[@-Z\\\\-_]")

    static func strip(_ text: String) -> String {
        guard text.contains("\u{1b}") else { return text }
        let range = NSRange(text.startIndex..., in: text)
        return escapes.stringByReplacingMatches(in: text, range: range, withTemplate: "")
    }
}

enum DiffPreview {
    static func rows(_ text: String) -> [DiffRow] {
        let lines = PlainText.strip(text).split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        let parsed = lines.map(parse)
        let isDiff = parsed.contains { $0.kind == .added || $0.kind == .removed }
        return isDiff ? parsed : lines.map { DiffRow(kind: .note, number: nil, text: $0) }
    }

    private static func parse(_ line: String) -> DiffRow {
        let trimmed = line.drop { $0 == " " }
        if trimmed == "⋮" { return DiffRow(kind: .gap, number: nil, text: "") }
        let digits = trimmed.prefix { $0.isNumber }
        let rest = trimmed.dropFirst(digits.count)
        // The gutter is padded to four columns; without that, "2 - step" in a plan would read as a removed line.
        let gutter = line.count - trimmed.count + digits.count
        guard !digits.isEmpty, gutter >= 4, rest.count >= 2, rest.first == " " else {
            return DiffRow(kind: .note, number: nil, text: line)
        }
        let marker = rest.dropFirst().first
        let body = String(rest.dropFirst(3))
        switch marker {
        case "+": return DiffRow(kind: .added, number: String(digits), text: body)
        case "-": return DiffRow(kind: .removed, number: String(digits), text: body)
        case " ": return DiffRow(kind: .context, number: String(digits), text: body)
        default: return DiffRow(kind: .note, number: nil, text: line)
        }
    }
}

extension String {
    fileprivate var capitalizedFirst: String { prefix(1).uppercased() + dropFirst() }
}

/// The transcript's rows, worked out again only when the transcript changes (a new frame, `lastSeq`) or the pending
/// approval does. Anything else that redraws the window, such as each keystroke in the message box, gets the rows it
/// already has: laying out a long conversation per keystroke made typing lag.
final class LayoutMemo {
    private var key: (seq: Int, count: Int, pendingId: String?)?
    private var cached: [TranscriptRow] = []
    /// How many times the rows were worked out, for tests.
    private(set) var computed = 0

    func rows(_ transcript: TranscriptState, pendingId: String?) -> [TranscriptRow] {
        let now = (seq: transcript.lastSeq, count: transcript.blocks.count, pendingId: pendingId)
        if let key, key.seq == now.seq, key.count == now.count, key.pendingId == now.pendingId { return cached }
        key = now
        cached = TranscriptLayout.rows(transcript.blocks, pendingId: pendingId)
        computed += 1
        return cached
    }
}
