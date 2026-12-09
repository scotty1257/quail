import Testing

@testable import Quail

/// The parser turns a reply into blocks so small models' Markdown (often code) draws as blocks, not backticks.
/// It never traps and keeps inline syntax in the strings for AttributedString to draw.
struct MarkdownTests {
    @Test func plainParagraph() {
        #expect(Markdown.blocks("Hello there") == [.paragraph("Hello there")])
    }

    @Test func blankLineSplitsParagraphs() {
        #expect(Markdown.blocks("First\n\nSecond") == [.paragraph("First"), .paragraph("Second")])
    }

    @Test func consecutiveLinesJoinIntoOneParagraph() {
        #expect(Markdown.blocks("one\ntwo") == [.paragraph("one\ntwo")])
    }

    @Test func headingsOneAndThree() {
        #expect(
            Markdown.blocks("# Title\n### Small") == [.heading(level: 1, text: "Title"), .heading(level: 3, text: "Small")])
    }

    @Test func fencedCodeWithLanguageIsClosed() {
        let text = "```swift\nlet x = 1\nprint(x)\n```"
        #expect(Markdown.blocks(text) == [.code(language: "swift", text: "let x = 1\nprint(x)", closed: true)])
    }

    @Test func unclosedFenceKeepsLinesSoFar() {
        let text = "```python\nprint(1)\nprint(2)"
        #expect(Markdown.blocks(text) == [.code(language: "python", text: "print(1)\nprint(2)", closed: false)])
    }

    @Test func fenceContentStaysCode() {
        let text = "```\n# not a heading\n- not a list\n```"
        #expect(Markdown.blocks(text) == [.code(language: nil, text: "# not a heading\n- not a list", closed: true)])
    }

    @Test func bulletsAcceptDashAndStar() {
        #expect(Markdown.blocks("- one\n* two") == [.bullets(["one", "two"])])
    }

    @Test func numberedListStartsAtFirstNumber() {
        #expect(Markdown.blocks("3. three\n4) four") == [.numbered(start: 3, items: ["three", "four"])])
    }

    @Test func indentedContinuationJoinsItsItem() {
        #expect(
            Markdown.blocks("- first\n  more about first\n- second")
                == [.bullets(["first\nmore about first", "second"])])
    }

    @Test func twoLineQuoteJoinsWithNewline() {
        #expect(Markdown.blocks("> a\n> b") == [.quote("a\nb")])
    }

    @Test func ruleLine() {
        #expect(Markdown.blocks("---") == [.rule])
    }

    @Test func inlineSyntaxStaysRawInParagraph() {
        #expect(Markdown.blocks("this is **bold** and `code`") == [.paragraph("this is **bold** and `code`")])
    }

    @Test func emptyTextHasNoBlocks() {
        #expect(Markdown.blocks("") == [])
    }

    @Test func onlyBlankLinesHaveNoBlocks() {
        #expect(Markdown.blocks("\n\n  \n") == [])
    }

    @Test func windowsLineEndingsWorkLikeNewlines() {
        #expect(
            Markdown.blocks("a\r\n\r\n```\r\ncode\r\n```")
                == [.paragraph("a"), .code(language: nil, text: "code", closed: true)])
    }
}
