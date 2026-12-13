import Foundation
import Testing
@testable import QuailProtocol

/// The shared fixtures live in the repository (see FixtureTests for the path arithmetic).
private let streamRoot: URL = {
    var url = URL(fileURLWithPath: #filePath)
    for _ in 0..<5 { url.deleteLastPathComponent() }
    return url.appendingPathComponent("test/fixtures/desktop/v1/streams")
}()

/// Every line of one stream fixture, as the event body the decoder would see once it is wrapped in an event frame.
private func streamBodies(_ name: String) throws -> [EventBody] {
    let text = try String(contentsOf: streamRoot.appendingPathComponent(name), encoding: .utf8)
    return try text.components(separatedBy: "\n").filter { !$0.isEmpty }.map { line in
        var frame = try #require(try JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any])
        frame["kind"] = "event"
        frame["sessionId"] = "s1"
        let wrapped = try String(decoding: JSONSerialization.data(withJSONObject: frame), as: UTF8.self)
        guard case .success(.event(_, _, _, let body)) = FrameDecoder.decode(wrapped) else {
            throw StreamError.undecodable(wrapped)
        }
        return body
    }
}

private enum StreamError: Error {
    case undecodable(String)
}

/// The body of one event frame written out in full, for the cases the fixtures don't cover.
private func frameBody(_ eventJSON: String) -> EventBody? {
    let line = #"{"kind":"event","sessionId":"s1","seq":1,"event":"# + eventJSON + "}"
    guard case .success(.event(_, _, _, let body)) = FrameDecoder.decode(line) else { return nil }
    return body
}

private func typedAgent(_ body: EventBody) -> AgentEventModel? {
    if case .agent(let model)? = body.typed { return model }
    return nil
}

private func typedController(_ body: EventBody) -> ControllerEventModel? {
    if case .controller(let model)? = body.typed { return model }
    return nil
}

private func approvalAnswer(_ answer: JSONValue) -> DecisionAnswer? {
    let body = EventBody.controller(
        kind: "approval.answered",
        fields: ["kind": .string("approval.answered"), "decisionId": .string("d1"), "answer": answer]
    )
    return typedController(body).flatMap { model in
        if case .approvalAnswered(_, let decision) = model { return decision }
        return nil
    }
}

struct TypedEventTests {
    @Test func everyStreamLineHasATypedModel() throws {
        let names = try FileManager.default.contentsOfDirectory(atPath: streamRoot.path).filter { $0.hasSuffix(".jsonl") }
        #expect(names.count == 10)
        for name in names {
            for body in try streamBodies(name) {
                #expect(body.typed != nil, "\(name) has a body with no typed model")
            }
        }
    }

    @Test func editApprovalAsksYesOrNoForEditFile() throws {
        let models = try streamBodies("edit-approval.jsonl").compactMap(\.typed)
        let requests = models.compactMap { model -> ApprovalRequestModel? in
            if case .controller(.approvalRequested(let request)) = model { return request }
            return nil
        }
        let request = try #require(requests.first)
        #expect(request.tool == "edit_file")
        #expect(request.choices.contains("yes"))
        #expect(request.choices.contains("no"))
        #expect(models.contains { model in
            if case .controller(.approvalAnswered) = model { return true }
            return false
        })
    }

    @Test func toolReadEndCarriesItsOutput() throws {
        let ends = try streamBodies("tool-read.jsonl").compactMap { body -> ToolResultModel? in
            if case .toolEnd(_, _, _, let result, _, _)? = typedAgent(body) { return result }
            return nil
        }
        let result = try #require(ends.first)
        #expect(!result.output.isEmpty)
    }

    @Test func planStepsKeepTheirStatuses() throws {
        let steps = try streamBodies("plan.jsonl").compactMap { body -> [PlanStepModel]? in
            if case .plan(let steps)? = typedAgent(body) { return steps }
            return nil
        }
        let statuses = try #require(steps.first).map(\.status)
        #expect(statuses == [.done, .inProgress, .pending])
    }

    @Test func interruptEndsTheTurnInterrupted() throws {
        let outcomes = try streamBodies("interrupt.jsonl").compactMap { body -> TurnOutcome? in
            if case .turnEnded(_, let outcome)? = typedController(body) { return outcome }
            return nil
        }
        #expect(outcomes == [.interrupted])
    }

    @Test func aToolEndResultReadsTruncatedWhenTheFrameSaysSo() throws {
        let truncated = frameBody(
            #"{"type":"tool_end","id":"c1","name":"read_file","label":"a","ms":1,"result":{"output":"x","truncated":true}}"#
        )
        let whole = frameBody(
            #"{"type":"tool_end","id":"c1","name":"read_file","label":"a","ms":1,"result":{"output":"x"}}"#
        )
        guard case .toolEnd(_, _, _, let yes, _, _)? = typedAgent(try #require(truncated)) else {
            Issue.record("expected a toolEnd")
            return
        }
        guard case .toolEnd(_, _, _, let no, _, _)? = typedAgent(try #require(whole)) else {
            Issue.record("expected a toolEnd")
            return
        }
        #expect(yes.truncated == true)
        #expect(no.truncated == false)
    }

    @Test func decisionAnswersMapToTheirCases() {
        #expect(approvalAnswer(.string("no")) == .no)
        #expect(approvalAnswer(.object(["feedback": .string("why")])) == .feedback("why"))
        #expect(approvalAnswer(.object(["edit": .object(["command": .string("ls")])])) == .edit(["command": .string("ls")]))
    }
}
