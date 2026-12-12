import Testing

@testable import Quail

/// The decision bar shows one button per answer the engine offered, in its order, and nothing it didn't offer: a
/// button for an answer the helper would refuse is a click that fails.
struct DecisionTextTests {
    @Test func everyOfferedAnswerGetsAButtonInOfferOrder() {
        let buttons = DecisionText.buttons(for: ["yes", "always", "project", "no", "feedback"])
        #expect(buttons.map(\.answer) == ["yes", "always", "project", "no", "feedback"])
        #expect(buttons.first?.title == "Allow once")
    }

    @Test func answersNotOfferedGetNoButton() {
        #expect(DecisionText.buttons(for: ["yes", "no"]).map(\.answer) == ["yes", "no"])
    }

    @Test func unknownAnswersAreLeftOutRatherThanGuessed() {
        #expect(DecisionText.buttons(for: ["yes", "someday", "no"]).map(\.answer) == ["yes", "no"])
    }
}

struct CommandEditTests {
    @Test func anOfferedEditGetsAnEditButton() {
        let buttons = DecisionText.buttons(for: ["yes", "no", "edit"])
        #expect(buttons.map(\.answer) == ["yes", "no", "edit"])
        #expect(buttons.last?.title == "Edit command…")
    }

    @Test func anEditedCommandIsSentAsAnEditAndAnUnchangedOneAsAllowOnce() {
        #expect(DecisionText.editAnswer(original: "npm test", edited: "npm test -- --watch=false")
            == .object(["edit": .object(["command": .string("npm test -- --watch=false")])]))
        #expect(DecisionText.editAnswer(original: "npm test", edited: "  npm test \n") == .string("yes"))
        #expect(DecisionText.editAnswer(original: "npm test", edited: "   ") == nil)
    }
}
