/// Typed models of the event bodies, so the app's store and views switch over cases instead of reading string keys. A
/// key typo becomes a compile error rather than a blank row. The conversions rely on EventShapes: the decoder has
/// already checked each body, so a missing or mistyped field here means the body was never decoded by it.

/// The risk of a tool call or an approval, as the engine labels it.
public enum Risk: String, Equatable, Sendable {
    case safe
    case write
    case exec
    case network
}

/// What a finished tool returned to the model. `truncated` is set when the output was cut to fit the context.
public struct ToolResultModel: Equatable, Sendable {
    public let output: String
    public let summary: String?
    public let truncated: Bool

    public init(output: String, summary: String?, truncated: Bool) {
        self.output = output
        self.summary = summary
        self.truncated = truncated
    }
}

public enum PlanStatus: String, Equatable, Sendable {
    case pending
    case inProgress = "in_progress"
    case done
}

public struct PlanStepModel: Equatable, Sendable {
    public let text: String
    public let status: PlanStatus

    public init(text: String, status: PlanStatus) {
        self.text = text
        self.status = status
    }
}

/// One engine event, as the transcript shows it. The cases follow the fourteen `type`s in events.ts.
public enum AgentEventModel: Equatable, Sendable {
    case thinking(text: String)
    case text(text: String)
    case assistant(role: String, content: String)
    case toolStart(id: String, name: String, label: String, risk: Risk?)
    case toolEnd(id: String, name: String, label: String, result: ToolResultModel, ms: Double, risk: Risk?)
    case toolProgress(id: String, text: String)
    case compacting
    case checkpoint
    /// `before` is the share of the usable context in use when the summary started (0.867 is 87%), not a count.
    case compacted(before: Double)
    case escalated(from: String, to: String, reason: String)
    case plan(steps: [PlanStepModel])
    case mode(planMode: Bool, auto: Bool)
    /// `discard` says the text before it should be dropped from the transcript; `ends` says the turn stops here.
    case notice(text: String, discard: Bool, ends: Bool)
    case request(promptTokens: Int, newTokens: Int)
}

public enum TurnOutcome: String, Equatable, Sendable {
    case done
    case interrupted
    case error
}

/// The person's answer to an approval: the four verbs, a note the model should read instead, or the command with the
/// user's edits.
public enum DecisionAnswer: Equatable, Sendable {
    case yes
    case always
    case project
    case no
    case feedback(String)
    case edit([String: JSONValue])
}

public struct ApprovalRequestModel: Equatable, Sendable {
    public let decisionId: String
    public let tool: String
    public let label: String
    public let risk: Risk
    public let preview: String?
    public let reason: String?
    public let rule: String?
    public let agent: String?
    public let choices: [String]

    public init(
        decisionId: String, tool: String, label: String, risk: Risk, preview: String?, reason: String?,
        rule: String?, agent: String?, choices: [String]
    ) {
        self.decisionId = decisionId
        self.tool = tool
        self.label = label
        self.risk = risk
        self.preview = preview
        self.reason = reason
        self.rule = rule
        self.agent = agent
        self.choices = choices
    }
}

/// A session-level change: turn boundaries, approvals, the queue, the status line and the session's lifecycle.
public enum ControllerEventModel: Equatable, Sendable {
    case turnStarted(turnId: String, input: String)
    case turnEnded(turnId: String, outcome: TurnOutcome)
    case approvalRequested(ApprovalRequestModel)
    case approvalAnswered(decisionId: String, answer: DecisionAnswer)
    case approvalExpired(decisionId: String)
    case queueUpdated(items: [String])
    /// `think` is "true" or "false", or the level string ("low", "medium", "high").
    case statusChanged(mode: String, auto: Bool, planMode: Bool, model: String, think: String)
    case sessionSaved(sessionId: String)
    case sessionClosed(sessionId: String, outcome: String)
}

public enum TypedEvent: Equatable, Sendable {
    case agent(AgentEventModel)
    case controller(ControllerEventModel)
}

extension EventBody {
    /// The typed model of this body, or nil for a body the decoder would not have produced (an unknown type or kind,
    /// or a field that is missing or mistyped).
    public var typed: TypedEvent? {
        switch self {
        case .event(let type, let fields):
            return agentModel(type: type, fields: fields).map { TypedEvent.agent($0) }
        case .controller(let kind, let fields):
            return controllerModel(kind: kind, fields: fields).map { TypedEvent.controller($0) }
        }
    }
}

// MARK: - Engine events

private func agentModel(type: String, fields f: [String: JSONValue]) -> AgentEventModel? {
    switch type {
    case "thinking":
        return f.txt("text").map { AgentEventModel.thinking(text: $0) }
    case "text":
        return f.txt("text").map { AgentEventModel.text(text: $0) }
    case "assistant":
        return assistantModel(f)
    case "tool_start":
        return toolStartModel(f)
    case "tool_end":
        return toolEndModel(f)
    case "compacting":
        return .compacting
    case "compacted":
        return f.num("before").map { AgentEventModel.compacted(before: $0) }
    case "escalated":
        return escalatedModel(f)
    case "checkpoint":
        return .checkpoint
    case "tool_progress":
        return toolProgressModel(f)
    case "plan":
        return planModel(f)
    case "mode":
        return modeModel(f)
    case "notice":
        return noticeModel(f)
    case "request":
        return requestModel(f)
    default:
        return nil
    }
}

private func assistantModel(_ f: [String: JSONValue]) -> AgentEventModel? {
    guard let message = f.dict("message"), let role = message.txt("role"), let content = message.txt("content") else {
        return nil
    }
    return .assistant(role: role, content: content)
}

private func toolStartModel(_ f: [String: JSONValue]) -> AgentEventModel? {
    guard let id = f.txt("id"), let name = f.txt("name"), let label = f.txt("label") else { return nil }
    return .toolStart(id: id, name: name, label: label, risk: riskField(f, "risk"))
}

private func toolEndModel(_ f: [String: JSONValue]) -> AgentEventModel? {
    guard let id = f.txt("id"), let name = f.txt("name"), let label = f.txt("label"), let ms = f.num("ms"),
        let result = toolResultModel(f.dict("result"))
    else {
        return nil
    }
    return .toolEnd(id: id, name: name, label: label, result: result, ms: ms, risk: riskField(f, "risk"))
}

private func toolResultModel(_ f: [String: JSONValue]?) -> ToolResultModel? {
    guard let f, let output = f.txt("output") else { return nil }
    return ToolResultModel(output: output, summary: f.txt("summary"), truncated: f.bit("truncated") ?? false)
}

private func toolProgressModel(_ f: [String: JSONValue]) -> AgentEventModel? {
    guard let id = f.txt("id"), let text = f.txt("text") else { return nil }
    return .toolProgress(id: id, text: text)
}

private func escalatedModel(_ f: [String: JSONValue]) -> AgentEventModel? {
    guard let from = f.txt("from"), let to = f.txt("to"), let reason = f.txt("reason") else { return nil }
    return .escalated(from: from, to: to, reason: reason)
}

private func planModel(_ f: [String: JSONValue]) -> AgentEventModel? {
    guard let steps = f.list("steps"), let models = allOrNil(steps, planStepModel) else { return nil }
    return .plan(steps: models)
}

private func planStepModel(_ value: JSONValue) -> PlanStepModel? {
    guard let f = value.objectValue, let text = f.txt("text"), let raw = f.txt("status"),
        let status = PlanStatus(rawValue: raw)
    else {
        return nil
    }
    return PlanStepModel(text: text, status: status)
}

private func modeModel(_ f: [String: JSONValue]) -> AgentEventModel? {
    guard let planMode = f.bit("planMode"), let auto = f.bit("auto") else { return nil }
    return .mode(planMode: planMode, auto: auto)
}

private func noticeModel(_ f: [String: JSONValue]) -> AgentEventModel? {
    guard let text = f.txt("text") else { return nil }
    return .notice(text: text, discard: f.bit("discard") ?? false, ends: f.bit("ends") ?? false)
}

private func requestModel(_ f: [String: JSONValue]) -> AgentEventModel? {
    guard let prompt = f.int("promptTokens"), let new = f.int("newTokens") else { return nil }
    return .request(promptTokens: prompt, newTokens: new)
}

// MARK: - Controller changes

private func controllerModel(kind: String, fields f: [String: JSONValue]) -> ControllerEventModel? {
    switch kind {
    case "turn.started":
        guard let turnId = f.txt("turnId"), let input = f.txt("input") else { return nil }
        return .turnStarted(turnId: turnId, input: input)
    case "turn.ended":
        guard let turnId = f.txt("turnId"), let raw = f.txt("outcome"), let outcome = TurnOutcome(rawValue: raw) else {
            return nil
        }
        return .turnEnded(turnId: turnId, outcome: outcome)
    case "approval.requested":
        return approvalRequestedModel(f)
    case "approval.answered":
        return approvalAnsweredModel(f)
    case "approval.expired":
        return f.txt("decisionId").map { ControllerEventModel.approvalExpired(decisionId: $0) }
    case "queue.updated":
        return f.list("items").flatMap { allOrNil($0, \.stringValue) }.map { ControllerEventModel.queueUpdated(items: $0) }
    case "status.changed":
        return statusChangedModel(f)
    case "session.saved":
        return f.txt("sessionId").map { ControllerEventModel.sessionSaved(sessionId: $0) }
    case "session.closed":
        guard let sessionId = f.txt("sessionId"), let outcome = f.txt("outcome") else { return nil }
        return .sessionClosed(sessionId: sessionId, outcome: outcome)
    default:
        return nil
    }
}

private func approvalRequestedModel(_ f: [String: JSONValue]) -> ControllerEventModel? {
    guard let decisionId = f.txt("decisionId"), let tool = f.txt("tool"), let label = f.txt("label"),
        let risk = riskField(f, "risk"), let choices = f.list("choices").flatMap({ allOrNil($0, \.stringValue) })
    else {
        return nil
    }
    let request = ApprovalRequestModel(
        decisionId: decisionId, tool: tool, label: label, risk: risk, preview: f.txt("preview"),
        reason: f.txt("reason"), rule: f.txt("rule"), agent: f.txt("agent"), choices: choices
    )
    return .approvalRequested(request)
}

private func approvalAnsweredModel(_ f: [String: JSONValue]) -> ControllerEventModel? {
    guard let decisionId = f.txt("decisionId"), let answer = f["answer"].flatMap(decisionAnswer) else { return nil }
    return .approvalAnswered(decisionId: decisionId, answer: answer)
}

/// The answer shapes from intents.ts: a verb string, `{"feedback": text}` or `{"edit": object}`. A question's `pick` and
/// `picks` have no model: the app that reads these never shows a question's options.
private func decisionAnswer(_ value: JSONValue) -> DecisionAnswer? {
    if let verb = value.stringValue {
        return verbAnswer(verb)
    }
    guard let members = value.objectValue else { return nil }
    if let text = members.txt("feedback") {
        return .feedback(text)
    }
    if let edits = members.dict("edit") {
        return .edit(edits)
    }
    return nil
}

private func verbAnswer(_ verb: String) -> DecisionAnswer? {
    switch verb {
    case "yes": return .yes
    case "always": return .always
    case "project": return .project
    case "no": return .no
    default: return nil
    }
}

private func statusChangedModel(_ f: [String: JSONValue]) -> ControllerEventModel? {
    guard let mode = f.txt("mode"), let auto = f.bit("auto"), let planMode = f.bit("planMode"),
        let model = f.txt("model"), let think = thinkText(f["think"])
    else {
        return nil
    }
    return .statusChanged(mode: mode, auto: auto, planMode: planMode, model: model, think: think)
}

/// The think setting as the status line shows it: a boolean becomes "true" or "false", a level stays as it is.
private func thinkText(_ value: JSONValue?) -> String? {
    switch value {
    case .bool(let on)?: return on ? "true" : "false"
    case .string(let level)?: return level
    default: return nil
    }
}

// MARK: - Field access

private func riskField(_ f: [String: JSONValue], _ key: String) -> Risk? {
    f.txt(key).flatMap { Risk(rawValue: $0) }
}

private func allOrNil<T>(_ items: [JSONValue], _ convert: (JSONValue) -> T?) -> [T]? {
    var out: [T] = []
    for item in items {
        guard let value = convert(item) else { return nil }
        out.append(value)
    }
    return out
}

extension Dictionary where Key == String, Value == JSONValue {
    fileprivate func txt(_ key: String) -> String? { self[key]?.stringValue }
    fileprivate func bit(_ key: String) -> Bool? { self[key]?.boolValue }
    fileprivate func num(_ key: String) -> Double? { self[key]?.numberValue }
    fileprivate func int(_ key: String) -> Int? { self[key]?.numberValue.map(clampedInteger) }
    fileprivate func dict(_ key: String) -> [String: JSONValue]? { self[key]?.objectValue }
    fileprivate func list(_ key: String) -> [JSONValue]? { self[key]?.arrayValue }
}
