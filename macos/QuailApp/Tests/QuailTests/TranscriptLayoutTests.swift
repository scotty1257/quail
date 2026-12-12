import QuailProtocol
import QuailStore
import Testing

@testable import Quail

private func tool(_ id: String, _ name: String, _ label: String, turn: String = "t1") -> Block {
    Block(
        id: id, turnId: turn,
        kind: .tool(
            callId: id, name: name, label: label, risk: .write, state: .done, progress: nil, ms: 10, summary: nil))
}

private func approval(_ id: String, _ name: String, _ label: String, answer: String?, turn: String = "t1") -> Block {
    Block(
        id: id, turnId: turn,
        kind: .approval(
            decisionId: "d-\(id)", tool: name, label: label, risk: .write, preview: nil, choices: ["yes", "no"],
            answer: answer))
}

private func reply(_ id: String, _ text: String, streaming: Bool = false) -> Block {
    Block(id: id, turnId: "t1", kind: .assistant(text: text, streaming: streaming, toolCalls: []))
}

/// The transcript draws a run of tool calls as one group, and folds an answered approval into the call it allowed.
struct TranscriptLayoutTests {
    @Test func consecutiveToolCallsFormOneActivityGroup() {
        let rows = TranscriptLayout.rows([
            reply("a", "Looking."), tool("b", "read_file", "a.py"), tool("c", "grep", "x"), reply("d", "Done."),
        ])
        #expect(rows.map(\.id) == ["a", "activity:b", "d"])
        guard case .activity(_, let items) = rows[1] else { Issue.record("no group"); return }
        #expect(items.map(\.id) == ["b", "c"])
    }

    @Test func anAnsweredApprovalFoldsIntoTheToolCallItAllowed() {
        let rows = TranscriptLayout.rows([approval("a", "edit_file", "x.py", answer: "yes"), tool("b", "edit_file", "x.py")])
        #expect(rows.count == 1)
        guard case .activity(_, let items) = rows[0] else { Issue.record("no group"); return }
        #expect(items.first?.approval == "yes")
    }

    @Test func aDeclinedApprovalWithNoToolCallStaysOnItsOwnRow() {
        let rows = TranscriptLayout.rows([approval("a", "run_command", "rm -rf x", answer: "no"), reply("b", "OK.")])
        #expect(rows.map(\.id) == ["a", "b"])
    }

    @Test func anApprovalInAnotherTurnDoesNotFold() {
        let rows = TranscriptLayout.rows([
            approval("a", "edit_file", "x.py", answer: "yes", turn: "t1"), tool("b", "edit_file", "x.py", turn: "t2"),
        ])
        #expect(rows.map(\.id) == ["a", "activity:b"])
    }

    @Test func thePendingApprovalIsLeftToTheDecisionCard() {
        let rows = TranscriptLayout.rows([approval("a", "edit_file", "x.py", answer: nil)], pendingId: "d-a")
        #expect(rows.isEmpty)
    }

    @Test func aReplyWithOnlyToolCallsDoesNotSplitTheGroup() {
        let rows = TranscriptLayout.rows([tool("a", "read_file", "a"), reply("b", ""), tool("c", "read_file", "c")])
        #expect(rows.map(\.id) == ["activity:a"])
    }

    @Test func aStreamingReplyStillGetsARowBeforeItsFirstWord() {
        #expect(TranscriptLayout.rows([reply("a", "", streaming: true)]).map(\.id) == ["a"])
    }
}

struct ToolTextTests {
    @Test func toolsReadAsVerbs() {
        #expect(ToolText.verb("edit_file") == "Edit")
        #expect(ToolText.verb("some_new_tool") == "Some new tool")
    }

    @Test func aLineCountSummaryIsADiffStat() {
        #expect(ToolText.diffStat("+3 -1")! == (3, 1))
        #expect(ToolText.diffStat("exit 0 · 1 lines") == nil)
        #expect(ToolText.diffStat("+x -1") == nil)
    }
}

/// Edit previews arrive as numbered lines ("   2 + text"); before this parser the bar tinted nothing, because it
/// looked for "+" and "-" at the start of the line.
struct DiffPreviewTests {
    @Test func numberedLinesAreClassifiedByTheirMarker() {
        let rows = DiffPreview.rows("   1   def greet(name):\n   2 -     print(a)\n   2 +     print(b)\n   ⋮\n  10   x")
        #expect(rows.map(\.kind) == [.context, .removed, .added, .gap, .context])
        #expect(rows[1] == DiffRow(kind: .removed, number: "2", text: "    print(a)"))
        #expect(rows[0].text == "def greet(name):")
    }

    @Test func aTruncationNoteStaysANote() {
        let rows = DiffPreview.rows("   1 + a\n   … 12 more diff lines")
        #expect(rows.last?.kind == .note)
    }

    @Test func aPreviewThatIsNotADiffIsShownAsWritten() {
        let rows = DiffPreview.rows("1. Read the file\n2 - not a diff line? no: it has no number gutter")
        #expect(rows.allSatisfy { $0.kind == .note })
        #expect(rows[0].text == "1. Read the file")
    }
}

/// The engine declines an approval nobody answers; the transcript must not read as though the user said no.
struct ApprovalLineTests {
    @Test func anExpiredApprovalSaysItWasNotAnswered() {
        #expect(
            ToolText.approvalLine(tool: "edit_file", label: "hello.py", answer: "no", expired: true)
                == "Edit hello.py: not answered in time, so Quail declined it")
    }

    @Test func anAnsweredApprovalSaysTheAnswer() {
        #expect(ToolText.approvalLine(tool: "run_command", label: "ls", answer: "no", expired: false) == "Run ls: declined")
        #expect(
            ToolText.approvalLine(tool: "run_command", label: "ls", answer: nil, expired: false) == "Run ls: waiting for you")
    }
}

/// Typing in the message box redraws the window; the transcript's rows and its replies' Markdown must not be worked
/// out again each keystroke, only when the transcript itself changes.
struct TranscriptMemoTests {
    @Test func rowsAreWorkedOutOncePerTranscriptChange() {
        var transcript = TranscriptState.empty
        transcript.blocks = [reply("a", "Hi."), tool("b", "read_file", "a.py")]
        transcript.lastSeq = 4
        let memo = LayoutMemo()
        let first = memo.rows(transcript, pendingId: nil)
        #expect(memo.rows(transcript, pendingId: nil) == first)
        #expect(memo.computed == 1)
        transcript.lastSeq = 5
        transcript.blocks.append(reply("c", "Done."))
        #expect(memo.rows(transcript, pendingId: nil).count == 3)
        #expect(memo.computed == 2)
        _ = memo.rows(transcript, pendingId: "d-x")
        #expect(memo.computed == 3)
    }

    @MainActor @Test func aRepliesMarkdownIsParsedOnceForTheSameText() {
        let cache = MarkdownCache(limit: 2)
        let text = "# Title\n\nSome **text**."
        #expect(cache.blocks(text) == Markdown.blocks(text))
        _ = cache.blocks(text)
        #expect(cache.parsed == 1)
        _ = cache.blocks("other")
        _ = cache.blocks("third")
        _ = cache.blocks(text)
        // The oldest entry made room, so the first text was parsed again: the cache stays small.
        #expect(cache.parsed == 4)
    }
}
