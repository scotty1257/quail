import QuailProtocol

/// Folds one replay frame into the transcript. A port of src/interaction/reduce.ts, so the terminal and the Mac app draw
/// the same rows from the same stream. The input is never changed.
///
/// A seq at or below `lastSeq` is a repeat (a reconnect replays the tail), so it is ignored. A skipped seq sets
/// `gapDetected`, and the frames after it still apply. A body the typed model can't read changes no rows, but its seq
/// still counts, as in the TS reducer, so a stream from a newer quail keeps its place.
public func reduce(_ state: TranscriptState, seq: Int, body: EventBody) -> TranscriptState {
    if seq <= state.lastSeq { return state }
    let gap = seq != state.lastSeq + 1
    var next = apply(state, seq: seq, body: body)
    next.lastSeq = seq
    next.gapDetected = state.gapDetected || gap
    return next
}

/// Folds a whole stream from an empty transcript, so a client that opens a finished turn builds the same blocks the
/// terminal does.
public func replay(_ frames: [(seq: Int, body: EventBody)]) -> TranscriptState {
    frames.reduce(TranscriptState.empty) { reduce($0, seq: $1.seq, body: $1.body) }
}

private func apply(_ state: TranscriptState, seq: Int, body: EventBody) -> TranscriptState {
    guard let typed = body.typed else { return state }
    switch typed {
    case .agent(let event):
        return applyEvent(state, seq: seq, event: event, fields: fieldsOf(body))
    case .controller(let change):
        return applyController(state, seq: seq, change: change)
    }
}

private func fieldsOf(_ body: EventBody) -> [String: JSONValue] {
    switch body {
    case .event(_, let fields), .controller(_, let fields):
        return fields
    }
}

// MARK: - Controller changes

private func applyController(_ state: TranscriptState, seq: Int, change: ControllerEventModel) -> TranscriptState {
    switch change {
    case .turnStarted(let turnId, let input):
        return startTurn(state, seq: seq, turnId: turnId, input: input)
    case .turnEnded(_, let outcome):
        var next = withBlocks(state, withoutRunningCompaction(state.blocks).map(stopStreaming))
        next.outcome = outcome
        return next
    case .approvalRequested(let request):
        let turn = turnOf(state)
        let kind = BlockKind.approval(
            decisionId: request.decisionId, tool: request.tool, label: request.label, risk: request.risk,
            preview: request.preview, choices: request.choices, answer: nil)
        return append(state, Block(id: idFor(turn, seq), turnId: turn, kind: kind))
    case .approvalAnswered(let decisionId, let answer):
        return answerApproval(state, decisionId: decisionId, answer: answerName(answer))
    default:
        return state
    }
}

/// The user's words are shown without the harness context in front of them. `hiddenDropped` counts the messages that
/// had some, so the UI can say that context was left out.
private func startTurn(_ state: TranscriptState, seq: Int, turnId: String, input: String) -> TranscriptState {
    let text = stripContext(input)
    let user = Block(id: idFor(turnId, seq), turnId: turnId, kind: .user(text: text))
    var next = append(state, user)
    next.turnId = turnId
    next.outcome = nil
    if text != input { next.hiddenDropped += 1 }
    return next
}

/// An answer is stored by its name: a verb as it was sent, or "feedback" or "edit" for an object answer.
private func answerName(_ answer: DecisionAnswer) -> String {
    switch answer {
    case .yes: return "yes"
    case .always: return "always"
    case .project: return "project"
    case .no: return "no"
    case .feedback: return "feedback"
    case .edit: return "edit"
    }
}

private func answerApproval(_ state: TranscriptState, decisionId: String, answer: String) -> TranscriptState {
    var blocks = state.blocks
    guard
        let at = blocks.lastIndex(where: { block in
            if case .approval(let id, _, _, _, _, _, _) = block.kind { return id == decisionId }
            return false
        }),
        case .approval(let id, let tool, let label, let risk, let preview, let choices, _) = blocks[at].kind
    else {
        return state
    }
    blocks[at] = blocks[at].updated(
        .approval(
            decisionId: id, tool: tool, label: label, risk: risk, preview: preview, choices: choices, answer: answer))
    return withBlocks(state, blocks)
}

// MARK: - Engine events

private func applyEvent(
    _ state: TranscriptState, seq: Int, event: AgentEventModel, fields: [String: JSONValue]
) -> TranscriptState {
    let turn = turnOf(state)
    let id = idFor(turn, seq)
    switch event {
    case .request:
        return withBlocks(state, withoutRunningCompaction(state.blocks))
    case .checkpoint:
        return state
    case .mode(let planMode, let auto):
        var next = state
        next.mode = ModeState(planMode: planMode, auto: auto)
        return next
    case .thinking(let text):
        return appendThinking(state, id: id, text: text)
    case .text(let text):
        return appendText(state, id: id, text: text)
    case .assistant(_, let content):
        return finishAssistant(state, id: id, content: content, toolCalls: toolCallNames(fields))
    case .notice(let text, let discard, let ends):
        return addNotice(state, id: id, text: text, discard: discard, ends: ends)
    case .toolStart(let callId, let name, let label, let risk):
        let kind = BlockKind.tool(
            callId: callId, name: name, label: label, risk: risk, state: .running, progress: nil, ms: nil, summary: nil)
        return append(endDraft(state, turn: turn), Block(id: id, turnId: turn, kind: kind))
    case .toolProgress(let callId, let text):
        return setToolProgress(state, callId: callId, progress: text)
    case .toolEnd(let callId, _, _, let result, let ms, _):
        return endTool(
            state, callId: callId, ms: ms, summary: result.summary,
            isError: resultFlag(fields, "isError"), hidden: resultFlag(fields, "hidden"))
    case .plan(let steps):
        return setPlan(state, id: id, steps: steps)
    case .compacting:
        return append(state, Block(id: id, turnId: turn, kind: .compaction(state: .running, before: nil)))
    case .compacted(let before):
        return finishCompaction(state, before: before)
    case .escalated(let from, let to, let reason):
        let kind = BlockKind.escalation(from: from, to: to, reason: reason)
        return append(state, Block(id: id, turnId: turn, kind: kind))
    }
}

/// A tool call ends the text before it: the model's message was complete when its tools started. Live, the
/// `assistant` event has already closed that draft. A replayed conversation has no such event, so without this the
/// answer that follows the tools would be appended to the words before them, above the tool rows.
private func endDraft(_ state: TranscriptState, turn: String) -> TranscriptState {
    guard let at = state.blocks.lastIndex(where: { isDraft($0, turn: turn) }) else { return state }
    var blocks = state.blocks
    blocks[at] = stopStreaming(blocks[at])
    return withBlocks(state, blocks)
}

/// Thinking streams into one block. It stays open until the text or the final reply starts.
private func appendThinking(_ state: TranscriptState, id: String, text: String) -> TranscriptState {
    let turn = turnOf(state)
    var blocks = state.blocks
    if let last = blocks.last, case .thinking(let soFar, true) = last.kind, last.turnId == turn {
        blocks[blocks.count - 1] = last.updated(.thinking(text: soFar + text, streaming: true))
        return withBlocks(state, blocks)
    }
    return append(state, Block(id: id, turnId: turn, kind: .thinking(text: text, streaming: true)))
}

/// Streamed text goes into one open assistant block. The final assistant event replaces that draft, so the reader
/// never sees the answer twice.
private func appendText(_ state: TranscriptState, id: String, text: String) -> TranscriptState {
    let turn = turnOf(state)
    var blocks = closeStreamingThinking(state.blocks)
    if let at = blocks.lastIndex(where: { isDraft($0, turn: turn) }), case .assistant(let soFar, _, let calls) = blocks[at].kind {
        blocks[at] = blocks[at].updated(.assistant(text: soFar + text, streaming: true, toolCalls: calls))
    } else {
        blocks.append(Block(id: id, turnId: turn, kind: .assistant(text: text, streaming: true, toolCalls: [])))
    }
    return withBlocks(state, blocks)
}

/// The model's final message for a step. It replaces the streamed draft (if there was one) with the complete text and
/// the names of the tools it called. Without a draft, a reply that only calls tools still gets a block, so the calls
/// are visible.
private func finishAssistant(
    _ state: TranscriptState, id: String, content: String, toolCalls: [String]
) -> TranscriptState {
    let turn = turnOf(state)
    var blocks = closeStreamingThinking(state.blocks)
    if let at = blocks.lastIndex(where: { isDraft($0, turn: turn) }) {
        blocks[at] = blocks[at].updated(.assistant(text: content, streaming: false, toolCalls: toolCalls))
    } else if !content.isEmpty || !toolCalls.isEmpty {
        blocks.append(Block(id: id, turnId: turn, kind: .assistant(text: content, streaming: false, toolCalls: toolCalls)))
    }
    return withBlocks(state, blocks)
}

/// A notice that discards means the step is being redone, so the text streamed for it is dropped (a watchdog retry).
/// The notice stays, so the reader sees why the text vanished.
private func addNotice(
    _ state: TranscriptState, id: String, text: String, discard: Bool, ends: Bool
) -> TranscriptState {
    let turn = turnOf(state)
    if discard {
        let kept = state.blocks.filter { !(isStreaming($0) && $0.turnId == turn) }
        let notice = Block(id: id, turnId: turn, kind: .notice(text: text, ends: false))
        return withBlocks(state, kept + [notice])
    }
    return append(state, Block(id: id, turnId: turn, kind: .notice(text: text, ends: ends)))
}

private func setToolProgress(_ state: TranscriptState, callId: String, progress: String) -> TranscriptState {
    guard
        let at = lastToolIndex(state.blocks, callId: callId),
        case .tool(let id, let name, let label, let risk, let toolState, _, let ms, let summary) = state.blocks[at].kind
    else {
        return state
    }
    var blocks = state.blocks
    blocks[at] = blocks[at].updated(
        .tool(
            callId: id, name: name, label: label, risk: risk, state: toolState, progress: progress, ms: ms,
            summary: summary))
    return withBlocks(state, blocks)
}

/// A hidden result leaves no row, so the transcript matches what the user was meant to see. Progress is cleared once
/// the tool has finished, because the summary replaces it.
private func endTool(
    _ state: TranscriptState, callId: String, ms: Double, summary: String?, isError: Bool, hidden: Bool
) -> TranscriptState {
    guard
        let at = lastToolIndex(state.blocks, callId: callId),
        case .tool(let id, let name, let label, let risk, _, _, _, _) = state.blocks[at].kind
    else {
        return state
    }
    var blocks = state.blocks
    if hidden {
        blocks.remove(at: at)
        return withBlocks(state, blocks)
    }
    let finished = BlockKind.tool(
        callId: id, name: name, label: label, risk: risk, state: isError ? .error : .done, progress: nil, ms: ms,
        summary: summary)
    blocks[at] = blocks[at].updated(finished)
    return withBlocks(state, blocks)
}

/// The plan is one block per turn: a new plan from the model replaces the steps rather than adding a second list.
private func setPlan(_ state: TranscriptState, id: String, steps: [PlanStepModel]) -> TranscriptState {
    let turn = turnOf(state)
    var blocks = state.blocks
    if let at = blocks.lastIndex(where: { block in
        if case .plan = block.kind { return block.turnId == turn }
        return false
    }) {
        blocks[at] = blocks[at].updated(.plan(steps: steps))
        return withBlocks(state, blocks)
    }
    return append(state, Block(id: id, turnId: turn, kind: .plan(steps: steps)))
}

/// The blocks without a compaction that is still running. The engine sends `compacted` as soon as a summary is done,
/// before its next request, so one still running at a request or at the end of the turn did not finish and nothing
/// was summarised: its row goes (src/interaction/reduce.ts, `withoutRunningCompaction`).
private func withoutRunningCompaction(_ blocks: [Block]) -> [Block] {
    blocks.filter { !isRunningCompaction($0) }
}

private func finishCompaction(_ state: TranscriptState, before: Double) -> TranscriptState {
    var blocks = state.blocks
    guard let at = blocks.lastIndex(where: { isRunningCompaction($0) }) else { return state }
    blocks[at] = blocks[at].updated(.compaction(state: .done, before: before))
    return withBlocks(state, blocks)
}

// MARK: - Helpers

private func turnOf(_ state: TranscriptState) -> String {
    state.turnId ?? "t0"
}

private func idFor(_ turnId: String, _ seq: Int) -> String {
    "\(turnId):\(seq)"
}

private func withBlocks(_ state: TranscriptState, _ blocks: [Block]) -> TranscriptState {
    var next = state
    next.blocks = blocks
    return next
}

private func append(_ state: TranscriptState, _ block: Block) -> TranscriptState {
    withBlocks(state, state.blocks + [block])
}

private extension Block {
    /// The same row (id and turn) with a new kind, so the block keeps its place while it changes.
    func updated(_ newKind: BlockKind) -> Block {
        Block(id: id, turnId: turnId, kind: newKind)
    }
}

/// A streaming assistant or thinking block: the only kinds whose text is still arriving.
private func isStreaming(_ block: Block) -> Bool {
    switch block.kind {
    case .assistant(_, let streaming, _), .thinking(_, let streaming):
        return streaming
    default:
        return false
    }
}

/// The open assistant draft of a turn: the block that streamed text is added to.
private func isDraft(_ block: Block, turn: String) -> Bool {
    if case .assistant(_, true, _) = block.kind { return block.turnId == turn }
    return false
}

private func isRunningCompaction(_ block: Block) -> Bool {
    if case .compaction(.running, _) = block.kind { return true }
    return false
}

private func stopStreaming(_ block: Block) -> Block {
    switch block.kind {
    case .assistant(let text, true, let calls):
        return block.updated(.assistant(text: text, streaming: false, toolCalls: calls))
    case .thinking(let text, true):
        return block.updated(.thinking(text: text, streaming: false))
    default:
        return block
    }
}

/// Thinking closes when the text or the final reply starts, so only one thinking block is ever open.
private func closeStreamingThinking(_ blocks: [Block]) -> [Block] {
    blocks.map { block in
        if case .thinking = block.kind { return stopStreaming(block) }
        return block
    }
}

private func lastToolIndex(_ blocks: [Block], callId: String) -> Int? {
    blocks.lastIndex { block in
        if case .tool(let id, _, _, _, _, _, _, _) = block.kind { return id == callId }
        return false
    }
}

/// The tool names the model asked for, from `message.tool_calls[].function.name`. Read from the raw fields because the
/// typed assistant event keeps only the role and the content.
private func toolCallNames(_ fields: [String: JSONValue]) -> [String] {
    guard case .object(let message)? = fields["message"], case .array(let calls)? = message["tool_calls"] else {
        return []
    }
    return calls.compactMap { call -> String? in
        guard
            case .object(let members) = call,
            case .object(let function)? = members["function"],
            case .string(let name)? = function["name"],
            !name.isEmpty
        else {
            return nil
        }
        return name
    }
}

/// A boolean flag on a tool result (`isError`, `hidden`). The typed result model keeps only the output and summary.
private func resultFlag(_ fields: [String: JSONValue], _ key: String) -> Bool {
    guard case .object(let result)? = fields["result"], case .bool(let flag)? = result[key] else { return false }
    return flag
}
