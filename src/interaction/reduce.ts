import type { Message } from 'ollama';
import type { AgentEvent, NoticeTone, NoticeTopic } from '../agent/events';
import type { Block, ControllerLine, Frame, TranscriptState } from './blocks';
import { ALLOWS, EMPTY_TRANSCRIPT, unwrappedCall } from './blocks';
import { keptCard, readCardDisplay } from './card';
import { readSources } from './citations';
import { readFinanceDisplay } from './finance';
import { readShownImages } from './images';
import { readMapDisplay } from './map';
import { isTickedList } from './question';
import { UNRUN_SUMMARIES } from './refusals';
import { stripContext } from './strip';
import { readWeatherDisplay } from './weather';

/**
 * Folds one replay frame into the transcript. Both clients draw the same rows from this, so a turn looks the same in
 * the terminal and the Mac app. Pure: the input is never changed, and a frame the reducer can't read is skipped
 * rather than thrown, because a stream from a newer quail should still show what it can.
 *
 * A frame at or below `lastSeq` is a repeat (a reconnect replays the tail), so it is ignored. A skipped seq is
 * recorded as a gap, and the frames after it still apply, so the reader sees the rest of the turn.
 */
export function reduce(state: TranscriptState, frame: Frame): TranscriptState {
  if (frame.seq <= state.lastSeq) return state;
  const gap = frame.seq !== state.lastSeq + 1;
  const applied = 'controller' in frame ? applyController(state, frame, frame.controller) : applyEvent(state, frame);
  return { ...applied, lastSeq: frame.seq, gapDetected: state.gapDetected || gap };
}

/**
 * Folds a whole stream from an empty transcript. Used by the tests and by a client that opens a finished turn, so
 * both clients build the same blocks from the same frames.
 */
export function replay(frames: Frame[]): TranscriptState {
  return frames.reduce((state, frame) => reduce(state, frame), EMPTY_TRANSCRIPT);
}

function turnOf(state: TranscriptState): string {
  return state.turnId ?? 't0';
}

function idFor(turnId: string, seq: number): string {
  return `${turnId}:${seq}`;
}

/** The seq of the frame that made a block, from its id (idFor). */
const seqOf = (block: Block): number => Number(block.id.slice(block.id.lastIndexOf(':') + 1));

function withBlocks(state: TranscriptState, blocks: Block[]): TranscriptState {
  return { ...state, blocks };
}

function append(state: TranscriptState, block: Block): TranscriptState {
  return withBlocks(state, [...state.blocks, block]);
}

function findLastIndex(blocks: Block[], matches: (b: Block) => boolean): number {
  for (let i = blocks.length - 1; i >= 0; i--) {
    if (matches(blocks[i] as Block)) return i;
  }
  return -1;
}

/** A streaming assistant or thinking block: the only kinds whose text is still arriving. */
function isStreaming(b: Block): boolean {
  return (b.kind === 'assistant' || b.kind === 'thinking') && b.streaming;
}

function stopStreaming(b: Block): Block {
  return (b.kind === 'assistant' || b.kind === 'thinking') && b.streaming ? { ...b, streaming: false } : b;
}

function closeStreamingThinking(blocks: Block[]): Block[] {
  return blocks.map((b) => (b.kind === 'thinking' ? stopStreaming(b) : b));
}

/** `{ at }` for a block made or finished by a frame that says when it happened; nothing for a frame that does not. */
function saidAt(frame: { at?: number }): { at?: number } {
  return typeof frame.at === 'number' ? { at: frame.at } : {};
}

function applyController(
  state: TranscriptState,
  frame: { seq: number; at?: number },
  line: ControllerLine | undefined,
): TranscriptState {
  const { seq } = frame;
  switch (line?.kind) {
    case 'turn.started':
      return startTurn(state, frame, line);
    case 'turn.ended':
      return { ...state, outcome: line.outcome, blocks: endTurn(withoutRunningCompaction(state.blocks), line) };
    case 'approval.requested':
      return append(state, {
        id: idFor(turnOf(state), seq),
        kind: 'approval',
        turnId: turnOf(state),
        decisionId: line.decisionId,
        tool: line.tool,
        label: line.label,
        risk: line.risk,
        preview: line.preview,
        ...(line.reason ? { reason: line.reason } : {}),
        ...(line.rule ? { rule: line.rule } : {}),
        ...(line.agent ? { agent: line.agent } : {}),
        ...(line.args ? { args: line.args } : {}),
        ...(line.command ? { command: line.command } : {}),
        ...(line.background ? { background: line.background } : {}),
        ...(line.rerunPrefix ? { rerunPrefix: line.rerunPrefix } : {}),
        ...(line.question ? { question: line.question } : {}),
        ...(line.shown ? { shown: line.shown } : {}),
        choices: line.choices,
      });
    case 'approval.answered':
      return answerApproval(state, line.decisionId, settledAs(line.answer));
    case 'approval.expired':
      return answerApproval(state, line.decisionId, { answer: 'expired' });
    // In the order it came, like every other block: kept apart, it stayed under the messages sent after it.
    case 'command.output':
      return append(state, {
        id: idFor(turnOf(state), seq),
        kind: 'output',
        turnId: turnOf(state),
        markdown: line.markdown,
        ...(line.drawing ? { drawing: line.drawing } : {}),
      });
    case 'transcript.reset':
      return EMPTY_TRANSCRIPT;
    default:
      return state;
  }
}

/**
 * The user's words are shown without the harness context in front of them. `hiddenDropped` counts those messages, so
 * the UI can say that some context was left out.
 */
function startTurn(
  state: TranscriptState,
  frame: { seq: number; at?: number },
  line: Extract<ControllerLine, { kind: 'turn.started' }>,
): TranscriptState {
  const text = stripContext(line.input);
  const user: Block = {
    id: idFor(line.turnId, frame.seq),
    kind: 'user',
    turnId: line.turnId,
    text,
    ...(line.line === undefined ? {} : { line: line.line }),
    ...saidAt(frame),
    ...(line.images?.length ? { images: line.images } : {}),
    ...(line.imagesGone ? { imagesGone: line.imagesGone } : {}),
    ...(line.untyped ? { untyped: line.untyped } : {}),
  };
  return {
    ...state,
    turnId: line.turnId,
    outcome: null,
    blocks: [...state.blocks, user],
    hiddenDropped: state.hiddenDropped + (text === line.input ? 0 : 1),
  };
}

/**
 * A turn is over: nothing streams any more, and the message it started with gets its number, when the turn says one
 * (the message is in the conversation now, so session.revise can name it). One that was not sent and is `queued` again
 * leaves the conversation, with the notices about it: the queue shows it, and that it was not sent.
 */
function endTurn(blocks: Block[], line: { turnId: string; turn?: number; queued?: true }): Block[] {
  if (line.queued) return blocks.filter((b) => b.turnId !== line.turnId || (b.kind !== 'user' && b.kind !== 'notice'));
  return blocks.map((b) => {
    if (b.kind === 'user' && b.turnId === line.turnId && line.turn !== undefined) return { ...b, turn: line.turn };
    return stopStreaming(b);
  });
}

/** How an approval block was settled: the name of its answer, the option or options chosen, and the owner's words. */
interface Settled {
  answer: string;
  picked?: number;
  picks?: number[];
  note?: string;
}

/**
 * An answer from the wire as its block shows it. A plain answer is its own name; an object answer is named by its
 * key, because a client words the outcome from the name alone ("Declined with a note") and must never take the
 * object for one. A pick keeps its option number beside the name, ticks keep theirs, and the owner's words are its
 * note, also the ones left beside ticks. Anything else is 'unknown': the engine said the decision is settled, so the
 * block stops offering buttons even when this build cannot say how it was answered.
 */
function settledAs(answer: unknown): Settled {
  if (typeof answer === 'string') return { answer };
  if (typeof answer !== 'object' || answer === null) return { answer: 'unknown' };
  const { pick, picks, feedback, edit } = answer as Record<string, unknown>;
  if (typeof pick === 'number' && Number.isInteger(pick) && pick >= 1) return { answer: 'pick', picked: pick };
  if (typeof picks === 'object' && picks !== null) return tickedAs(picks);
  if (typeof feedback === 'string') return { answer: 'feedback', ...noteOf(feedback) };
  if (typeof edit === 'object' && edit !== null) return { answer: 'edit' };
  return { answer: 'unknown' };
}

/** settledAs for the ticks of a question that takes several options. */
function tickedAs({ options, words }: { options?: unknown; words?: unknown }): Settled {
  return isTickedList(options) ? { answer: 'picks', picks: options, ...noteOf(words) } : { answer: 'unknown' };
}

/** The owner's own words as a block's note; left out when they are blank. */
function noteOf(words: unknown): { note?: string } {
  return typeof words === 'string' && words.trim() ? { note: words } : {};
}

function answerApproval(state: TranscriptState, decisionId: string, settled: Settled): TranscriptState {
  const at = findLastIndex(state.blocks, (b) => b.kind === 'approval' && b.decisionId === decisionId);
  const approval = state.blocks[at];
  if (approval?.kind !== 'approval') return state;
  return withBlocks(state, state.blocks.with(at, { ...approval, ...settled }));
}

function applyEvent(state: TranscriptState, frame: { seq: number; at?: number; event: AgentEvent }): TranscriptState {
  const event = frame.event;
  const turn = turnOf(state);
  const id = idFor(turn, frame.seq);
  switch (event?.type) {
    case 'request':
      return { ...state, blocks: withoutRunningCompaction(state.blocks), requestSeq: frame.seq };
    case 'checkpoint':
      return state;
    case 'mode':
      return { ...state, mode: { planMode: event.planMode, auto: event.auto } };
    case 'thinking':
      return appendThinking(state, id, event.text, saidAt(frame));
    case 'text':
      return appendText(state, id, event.text, saidAt(frame));
    case 'assistant':
      return finishAssistant(state, id, event.message, saidAt(frame));
    case 'notice':
      return addNotice(state, id, event);
    case 'tool_start':
      return append(endDraft(state, turn), {
        id,
        kind: 'tool',
        turnId: turn,
        callId: event.id,
        name: event.name,
        label: event.label,
        risk: event.risk,
        state: 'running',
      });
    // The model has stopped thinking and is writing a call: the store keeps which one, and the thought is over.
    case 'tool_draft':
      return withBlocks(state, closeStreamingThinking(state.blocks));
    // Shown while it is true and never part of the transcript: the store and the terminal keep the newest.
    case 'reading':
      return state;
    case 'tool_progress':
      return setToolProgress(state, event.id, event.text);
    case 'tool_end':
      return state.blocks.some((b) => b.kind === 'tool' && b.callId === event.id)
        ? endTool(state, event.id, event)
        : addUnstarted(state, id, event);
    case 'plan':
      return setPlan(state, id, event.steps);
    case 'compacting':
      return append(state, { id, kind: 'compaction', turnId: turn, state: 'running' });
    case 'compacted':
      return finishCompaction(state, event.before);
    case 'escalated':
      return append(state, {
        id,
        kind: 'escalation',
        turnId: turn,
        from: event.from,
        to: event.to,
        reason: event.reason,
      });
    default:
      return state;
  }
}

/**
 * A tool call ends the text before it: the model's message was complete when its tools started. Live, the
 * `assistant` event has already closed that draft. A replayed conversation has no such event (replay.ts), so without
 * this the answer that follows the tools would be appended to the words before them, above the tool rows.
 */
function endDraft(state: TranscriptState, turn: string): TranscriptState {
  const index = findLastIndex(state.blocks, (b) => b.kind === 'assistant' && b.streaming && b.turnId === turn);
  const draft = state.blocks[index];
  return draft ? withBlocks(state, state.blocks.with(index, stopStreaming(draft))) : state;
}

/**
 * Thinking streams into one block. It stays open until the text or the final reply starts. It takes the time of its
 * first delta, and how long it has taken is measured to its latest one, which is all a client that sees only frames
 * can know of it ("Thought for 4 s"). A slash command can print its output in the middle of a thought: the thought
 * goes on where it was, rather than as a second one under the output.
 */
function appendThinking(state: TranscriptState, id: string, text: string, at: { at?: number }): TranscriptState {
  const turn = turnOf(state);
  const index = findLastIndex(state.blocks, (b) => b.kind !== 'output');
  const last = state.blocks[index];
  if (last?.kind === 'thinking' && last.streaming && last.turnId === turn) {
    const ms = last.at !== undefined && at.at !== undefined ? { ms: Math.max(0, at.at - last.at) } : {};
    return withBlocks(state, state.blocks.with(index, { ...last, text: last.text + text, ...ms }));
  }
  const timed = at.at === undefined ? {} : { at: at.at, ms: 0 };
  return append(state, { id, kind: 'thinking', turnId: turn, text, streaming: true, ...timed });
}

/**
 * Streamed text goes into one open assistant block. The final assistant event replaces that draft, so the reader
 * never sees the answer twice. The block takes the time of its first words.
 */
function appendText(state: TranscriptState, id: string, text: string, at: { at?: number }): TranscriptState {
  const turn = turnOf(state);
  const blocks = closeStreamingThinking(state.blocks);
  const index = findLastIndex(blocks, (b) => b.kind === 'assistant' && b.streaming && b.turnId === turn);
  const draft = blocks[index];
  if (draft?.kind === 'assistant') return withBlocks(state, blocks.with(index, { ...draft, text: draft.text + text }));
  return withBlocks(state, [
    ...blocks,
    { id, kind: 'assistant', turnId: turn, text, streaming: true, toolCalls: [], ...at },
  ]);
}

/**
 * The model's final message for a step. It replaces the streamed draft (if there was one) with the complete text and
 * the names of the tools it called. Without a draft, a reply that only calls tools still gets a block, so the calls
 * are visible. The finished block takes this frame's time: when the answer was complete, which is also the time a
 * saved conversation keeps for it.
 */
function finishAssistant(state: TranscriptState, id: string, message: Message, at: { at?: number }) {
  const turn = turnOf(state);
  const content = message?.content ?? '';
  const toolCalls = (message?.tool_calls ?? []).flatMap((c) => (c.function?.name ? [unwrappedCall(c).name] : []));
  const blocks = closeStreamingThinking(state.blocks);
  const index = findLastIndex(blocks, (b) => b.kind === 'assistant' && b.streaming && b.turnId === turn);
  const draft = blocks[index];
  if (draft?.kind === 'assistant') {
    return withBlocks(state, blocks.with(index, { ...draft, text: content, streaming: false, toolCalls, ...at }));
  }
  if (!content && toolCalls.length === 0) return withBlocks(state, blocks);
  return withBlocks(state, [
    ...blocks,
    { id, kind: 'assistant', turnId: turn, text: content, streaming: false, toolCalls, ...at },
  ]);
}

/**
 * A notice that discards means the step is being redone, so what its request produced is dropped (a watchdog
 * retry): the text still streaming, and the thought before it, which ended when the text or a tool call began. The
 * notice stays, so the reader sees why the text vanished. Its tone, topic and chip are copied in both
 * cases.
 */
function addNotice(
  state: TranscriptState,
  id: string,
  event: { text: string; discard?: boolean; ends?: true; tone?: NoticeTone; topic?: NoticeTopic; chip?: string },
) {
  const turn = turnOf(state);
  const look = noticeLook(event);
  if (event.discard) {
    const kept = state.blocks.filter((b) => !(b.turnId === turn && (isStreaming(b) || isRequestThought(state, b))));
    return withBlocks(state, [...kept, { id, kind: 'notice', turnId: turn, text: event.text, ends: false, ...look }]);
  }
  return append(state, { id, kind: 'notice', turnId: turn, text: event.text, ends: event.ends === true, ...look });
}

/** A thought of the newest model request, streaming or over. */
const isRequestThought = (state: TranscriptState, b: Block): boolean =>
  b.kind === 'thinking' && state.requestSeq !== undefined && seqOf(b) > state.requestSeq;

const NOTICE_TONES: readonly NoticeTone[] = ['info', 'accent', 'ok', 'error'];

/**
 * A notice's tone, topic and chip as a block keeps them. Only the values there are: an unknown tone from some other
 * engine leaves the notice a warning, an unknown topic leaves it the tone's mark, and an empty chip leaves it a line.
 */
function noticeLook(event: { tone?: NoticeTone; topic?: NoticeTopic; chip?: string }) {
  return {
    ...(event.tone && NOTICE_TONES.includes(event.tone) ? { tone: event.tone } : {}),
    ...(event.topic === 'thinking' ? { topic: event.topic } : {}),
    ...(typeof event.chip === 'string' && event.chip ? { chip: event.chip } : {}),
  };
}

function setToolProgress(state: TranscriptState, callId: string, progress: string): TranscriptState {
  const at = findLastIndex(state.blocks, (b) => b.kind === 'tool' && b.callId === callId);
  const tool = state.blocks[at];
  if (tool?.kind !== 'tool') return state;
  return withBlocks(state, state.blocks.with(at, { ...tool, progress }));
}

/** How a call ends on the owner's no to it or to a plan. A Stop while it waited for them settles its card as a no too. */
const OWNERS_WORD: ReadonlySet<string> = new Set(['declined', 'plan rejected', 'changes requested', 'interrupted']);

/**
 * A call that failed before it started, because quail refused it (bad arguments, an unknown tool, a rule, a hook):
 * its failed row is made here, where the terminal draws it. There is none for a call whose card says what came of it,
 * which the page keeps in view and the terminal does not: one the owner declined or stopped, or, since it did not
 * fail, an answered question or an approved plan. A call that ran and failed started before this page did, which
 * begins in the middle of the turn.
 */
function addUnstarted(
  state: TranscriptState,
  id: string,
  end: Extract<AgentEvent, { type: 'tool_end' }>,
): TranscriptState {
  const { isError, hidden, summary } = end.result ?? {};
  const turnId = turnOf(state);
  if (!isError || hidden || summary === undefined || !UNRUN_SUMMARIES.has(summary)) return state;
  if (OWNERS_WORD.has(summary) && refusedOnCard(state.blocks, turnId, end.name, summary)) return state;
  return append(endDraft(state, turnId), {
    id,
    kind: 'tool',
    turnId,
    callId: end.id,
    name: end.name,
    label: end.label,
    risk: end.risk,
    state: 'error',
    ms: end.ms,
    summary,
  });
}

/**
 * Whether the newest card of this tool in the turn says how a call with this summary ended: it is settled, and not
 * with a yes. A card sent back with words is an earlier call's when this one was stopped, since a Stop is no answer.
 */
function refusedOnCard(blocks: readonly Block[], turnId: string, tool: string, summary: string): boolean {
  const card = blocks.findLast((b) => b.kind === 'approval' && b.turnId === turnId && b.tool === tool);
  if (card?.kind !== 'approval' || card.answer === undefined || ALLOWS.has(card.answer)) return false;
  return summary !== 'interrupted' || card.answer !== 'feedback';
}

/**
 * A hidden result leaves no row, so the transcript matches what the user was meant to see. Progress is cleared once
 * the tool has finished, because the summary replaces it. A result's map, sources, pictures and forecast are read here
 * and nowhere later, so a client only ever draws checked ones: a value that is not exactly a map (or a source list,
 * picture list or forecast), or one on a failed call, leaves the row without.
 * A failure wins over a warning, should a result ever say both.
 */
function endTool(
  state: TranscriptState,
  callId: string,
  end: {
    result: {
      isError?: boolean;
      warning?: boolean;
      hidden?: boolean;
      summary?: string;
      map?: unknown;
      sources?: unknown;
      shownImages?: unknown;
      weather?: unknown;
      finance?: unknown;
      card?: unknown;
      effect?: unknown;
    };
    ms: number;
  },
): TranscriptState {
  const at = findLastIndex(state.blocks, (b) => b.kind === 'tool' && b.callId === callId);
  const tool = state.blocks[at];
  if (tool?.kind !== 'tool') return state;
  if (end.result?.hidden)
    return withBlocks(
      state,
      state.blocks.filter((_, i) => i !== at),
    );
  const map = end.result?.isError ? undefined : readMapDisplay(end.result?.map);
  const sources = end.result?.isError ? undefined : readSources(end.result?.sources);
  const shownImages = end.result?.isError ? undefined : readShownImages(end.result?.shownImages);
  const weather = end.result?.isError ? undefined : readWeatherDisplay(end.result?.weather);
  const finance = end.result?.isError ? undefined : readFinanceDisplay(end.result?.finance);
  const card = keptCard(readCardDisplay(end.result?.card), end.result?.isError);
  const effect = effectId(end.result?.effect);
  return withBlocks(
    state,
    state.blocks.with(at, {
      ...tool,
      state: end.result?.isError ? 'error' : end.result?.warning ? 'warning' : 'done',
      ms: end.ms,
      summary: end.result?.summary,
      progress: undefined,
      ...(map ? { map } : {}),
      ...(sources ? { sources } : {}),
      ...(shownImages ? { shownImages } : {}),
      ...(weather ? { weather } : {}),
      ...(finance ? { finance } : {}),
      ...(card ? { card } : {}),
      ...(effect === undefined ? {} : { effect }),
    }),
  );
}

/** The id of an effect's row as a result carries it, or undefined for anything but a whole number above 0. */
const effectId = (effect: unknown): number | undefined =>
  typeof effect === 'number' && Number.isSafeInteger(effect) && effect > 0 ? effect : undefined;

/** The plan is one block per turn: a new plan from the model replaces the steps rather than adding a second list. */
function setPlan(state: TranscriptState, id: string, steps: Extract<Block, { kind: 'plan' }>['steps']) {
  const turn = turnOf(state);
  const at = findLastIndex(state.blocks, (b) => b.kind === 'plan' && b.turnId === turn);
  const plan = state.blocks[at];
  if (plan?.kind === 'plan') return withBlocks(state, state.blocks.with(at, { ...plan, steps }));
  return append(state, { id, kind: 'plan', turnId: turn, steps });
}

const isRunningCompaction = (b: Block): boolean => b.kind === 'compaction' && b.state === 'running';

/**
 * The blocks without a compaction that is still running. The engine sends `compacted` as soon as a summary is done,
 * before its next request, so one that is still running at a request or at the end of the turn did not finish (the
 * model stalled or was cut off, or the turn was stopped) and nothing was summarised. Its row goes, as the terminal's
 * "Summarizing" phase does, so it does not stay "under way" for the rest of the conversation. The same array comes
 * back when there is none.
 */
function withoutRunningCompaction(blocks: Block[]): Block[] {
  return blocks.some(isRunningCompaction) ? blocks.filter((b) => !isRunningCompaction(b)) : blocks;
}

function finishCompaction(state: TranscriptState, before: number): TranscriptState {
  const at = findLastIndex(state.blocks, isRunningCompaction);
  const compaction = state.blocks[at];
  if (compaction?.kind !== 'compaction') return state;
  return withBlocks(state, state.blocks.with(at, { ...compaction, state: 'done', before }));
}
