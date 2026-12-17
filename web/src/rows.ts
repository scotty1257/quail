import type { Block } from '../../src/interaction/blocks';
import { type Source, sourcesForAnswer } from '../../src/interaction/citations';
import type { MapDisplay } from '../../src/interaction/map';
import type { ModelChoice } from '../../src/interaction/models';
import type { TurnStats, TurnStatsState } from '../../src/interaction/turnstats';
import { duration } from '../../src/util/duration';
import {
  type Activity,
  activityPhase,
  activitySummary,
  asideIds,
  callPhase,
  currentStep,
  deedsSentence,
  echoesPlan,
  foldActivity,
  foldRun,
  foldsActivity,
  type TurnMap,
  thoughtWords,
  toolRowVerb,
  turnMaps,
  verbHidesName,
} from './activity';
import { declinedTurns, hasActions, type StatsView, statsAnswers, statsView } from './turnfoot';

/**
 * The transcript as a list of rows, worked out from the blocks alone so a test can ask what is drawn and in what order
 * without rendering. Transcript.tsx turns each row into its element and decides nothing; what the owner does on the
 * page (the message he clicked, the one he is editing, what arrived while he watched) stays there, by row id.
 */

type ToolBlock = Extract<Block, { kind: 'tool' }>;
type UserBlock = Extract<Block, { kind: 'user' }>;
type Reply = Extract<Block, { kind: 'assistant' }>;
type ApprovalBlock = Extract<Block, { kind: 'approval' }>;
type PlanBlock = Extract<Block, { kind: 'plan' }>;

/** The newest tool result in full, as the store keeps it. The last tool row it belongs to can expand to show it. */
export interface LastOutput {
  name: string;
  label: string;
  text: string;
}

/**
 * How a system line reads, with the terminal's mark and colour for each (src/ui/components.tsx Notice), as the
 * terminal draws the same events (src/ui/turn.tsx): a warning, which a notice is unless the engine marks it as
 * information and a switch of model always is, or information, which a routine notice and a compaction are.
 */
export type LineTone = 'warn' | 'info';

/** The owner's message, with the images this page sent with it. */
export interface UserRow {
  kind: 'user';
  id: string;
  turnId: string;
  block: UserBlock;
  sent?: string[];
}

/**
 * One of quail's replies. `actions` says it has the row under it (finished, with words: see hasActions); `aside` that
 * it is an aside before a tool call, whose row has Copy alone; `stats` the turn's stats when this answer carries them.
 */
export interface AnswerRow {
  kind: 'assistant';
  id: string;
  turnId: string;
  block: Reply;
  aside: boolean;
  actions: boolean;
  stats?: StatsView;
  /** The sources its `[n]` link to: the latest search's before it in its turn (sourcesForAnswer). */
  sources?: Source[];
}

/** A thought: open while it streams, folded to how long it took once it is done. */
export interface ThinkingRow {
  kind: 'thinking';
  id: string;
  turnId: string;
  text: string;
  streaming: boolean;
  /** "Thinking…" while it streams; after, how long it took ("Thought for 4 s"), or "Thought" when that is unknown. */
  title: string;
}

export interface PlanRow {
  kind: 'plan';
  id: string;
  turnId: string;
  steps: PlanBlock['steps'];
}

/** A line quail adds to the conversation: a notice, a compaction or a switch of model, in its tone. */
export interface SystemRow {
  kind: 'notice' | 'compaction' | 'escalation';
  id: string;
  turnId: string;
  tone: LineTone;
  text: string;
}

/** An approval card; `focused` for the one still waiting for an answer, which takes focus. */
export interface ApprovalRow {
  kind: 'approval';
  id: string;
  turnId: string;
  block: ApprovalBlock;
  focused: boolean;
}

/** One tool call's line, worded and timed. */
export interface ToolCallRow {
  id: string;
  name: string;
  label: string;
  state: ToolBlock['state'];
  /** The plain verb it leads with (toolRowVerb). */
  verb: string;
  /** The verb says nothing of the tool, so a screen reader hears its name after it (verbHidesName). */
  sayName: boolean;
  /** Its progress while it runs, its summary after. */
  detail?: string;
  /** How long it took, or '' when unknown. */
  time: string;
  /** What opening the row shows; undefined for a row with nothing more, which does not open (toolHasMore). */
  more?: string;
}

/**
 * A piece of a run of tool calls: one call, or (code and work) a run folded into one line (foldRun). Each carries the
 * maps of its calls, drawn after it.
 */
export type ToolPiece =
  | { kind: 'call'; call: ToolCallRow; maps: TurnMap[] }
  | { kind: 'run'; id: string; words: string; time: string; calls: ToolCallRow[]; maps: TurnMap[] };

/** A run of tool calls, drawn as one group. Its id is its first call's. */
export interface ToolsRow {
  kind: 'tools';
  id: string;
  turnId: string;
  pieces: ToolPiece[];
}

/**
 * One turn's steps folded into one line (chat and ask). `title` is what the closed line says in its phase: the step
 * at work while it runs, that quail waits while an approval does, a summary once done (with what failed and what the
 * owner declined or stopped said apart). Opened, a turn that only thought shows its `thought`; any other its `steps`.
 */
export interface ActivityRow {
  kind: 'activity';
  id: string;
  turnId: string;
  /** The first step's id: the line arrives live with it. */
  firstStep: string;
  phase: 'running' | 'waiting' | 'done';
  title: { text: string; failed?: string; unrun?: string };
  thought?: string;
  steps: TranscriptRow[];
}

/** A map a folded turn found, on a row of its own after its activity line and so above the answer. */
export interface MapRow {
  kind: 'map';
  id: string;
  turnId: string;
  map: MapDisplay;
}

/** The stats of a finished turn with no answer row to carry them, on a line of their own after the turn. */
export interface TurnStatsRow {
  kind: 'turn-stats';
  id: string;
  turnId: string;
  stats: StatsView;
}

/** A row of the transcript: one kind per thing it draws. */
export type TranscriptRow =
  | UserRow
  | AnswerRow
  | ThinkingRow
  | PlanRow
  | SystemRow
  | ApprovalRow
  | ToolsRow
  | ActivityRow
  | MapRow
  | TurnStatsRow;

/** What the rows are worked out from. */
export interface RowsInput {
  blocks: Block[];
  /** The conversation's mode: chat and ask fold each turn's steps into one line (foldsActivity). */
  mode: string;
  /** A turn is running (the phase is anything but idle): the newest turn's line may be, and its asides are steps. */
  live: boolean;
  /** How each turn performed: a finished turn's answer gets its stats. Left out, no turn has them. */
  stats?: TurnStatsState['turns'];
  /** The model each finished turn used, which leads its stats. */
  turnModels?: Readonly<Record<string, string>>;
  /** The page's model catalogue, which names a model in the stats as the model buttons name it. */
  models?: readonly Pick<ModelChoice, 'id' | 'name'>[];
  /** The newest tool result in full: the newest tool row it belongs to opens to it. */
  lastOutput?: LastOutput;
  /** The images this page sent with a message, by the message's id. */
  sentImages?: ReadonlyMap<string, string[]>;
}

/** What every row is drawn with, worked out once for the whole transcript. */
interface Context {
  live: boolean;
  asides: ReadonlySet<string>;
  lastToolId?: string;
  lastOutput?: LastOutput;
  waiting?: string;
  statsAnswers: ReadonlyMap<string, string>;
  /** Each answer's sources, by the answer's id; an answer with none is absent. */
  sources: ReadonlyMap<string, Source[]>;
  declined: ReadonlySet<string>;
  firstTurn?: string;
  input: RowsInput;
}

/**
 * The transcript's rows, in order. In chat and ask each turn's steps fold into an activity line, with the maps the
 * turn found as rows after it; in code and work every step is a row, and a long run of tool calls folds into one line.
 * A finished turn's stats go in its answer's row, or on a line of their own when it has none.
 */
export function transcriptRows(input: RowsInput): TranscriptRow[] {
  const { blocks, live } = input;
  const asides = asideIds(blocks, live);
  const ctx: Context = {
    live,
    asides,
    lastToolId: blocks.findLast((b) => b.kind === 'tool')?.id,
    lastOutput: input.lastOutput,
    waiting: blocks.findLast((b) => b.kind === 'approval' && b.answer === undefined)?.id,
    statsAnswers: statsAnswers(blocks, asides),
    sources: answerSources(blocks),
    declined: declinedTurns(blocks),
    // The first message's turn: a notice can come before it, on a turn of its own.
    firstTurn: blocks.find((b) => b.kind === 'user')?.turnId,
    input,
  };
  return rowsOf(foldsActivity(input.mode) ? foldActivity(blocks, live) : blocks, ctx, true);
}

/** The sources each answer's citations link to, read from the unfolded blocks, where a turn's searches still sit. */
function answerSources(blocks: readonly Block[]): Map<string, Source[]> {
  const out = new Map<string, Source[]>();
  blocks.forEach((block, i) => {
    if (block.kind !== 'assistant') return;
    const sources = sourcesForAnswer(blocks, i);
    if (sources) out.set(block.id, sources);
  });
  return out;
}

/**
 * The transcript's blocks with each run of tool calls gathered into one group, as the Mac app draws them: a turn that
 * reads six files is one card of six lines, not six cards. Two blocks have nothing to draw and are left out, so they
 * neither leave an empty row nor part the tool calls either side of them:
 *
 * - a reply with no words (a step that only called tools), whose row would leave a gap under the message before it;
 * - a call of the plan tool that only echoes the plan list drawn for its turn (see echoesPlan). A folded transcript
 *   has left these out already, so here `blocks` is the whole transcript, which holds the turn's list.
 */
export function groupBlocks(blocks: Block[]): (Block | ToolBlock[])[] {
  const out: (Block | ToolBlock[])[] = [];
  for (const block of blocks) {
    if (block.kind === 'assistant' && block.text.trim() === '') continue;
    if (echoesPlan(block, blocks)) continue;
    const last = out.at(-1);
    if (block.kind === 'tool' && Array.isArray(last)) last.push(block);
    else out.push(block.kind === 'tool' ? [block] : block);
  }
  return out;
}

type Group = Block | ToolBlock[] | Activity;

/** groupBlocks for rows that may hold activity lines: each line stands alone, and the blocks between are grouped. */
function groupRows(rows: (Block | Activity)[]): Group[] {
  const out: Group[] = [];
  let run: Block[] = [];
  const flush = () => {
    out.push(...groupBlocks(run));
    run = [];
  };
  for (const row of rows) {
    if (row.kind !== 'activity') run.push(row);
    else {
      flush();
      out.push(row);
    }
  }
  flush();
  return out;
}

const turnOf = (g: Group) => (Array.isArray(g) ? (g.at(-1)?.turnId ?? '') : g.turnId);
const isNotice = (g: Group) => !Array.isArray(g) && g.kind === 'notice';

/**
 * The groups a turn's own stats line goes after, for a turn with no answer row to carry them: each turn's last group
 * that is not a notice. The engine can send a notice after the turn has ended (what it remembered, a conversation
 * reopened from its save), and the reducer gives it the finished turn's id; anchored on the last row, the line would
 * jump under it. A turn of notices alone takes its last one.
 */
function lineAnchors(groups: readonly Group[]): Set<number> {
  const last = new Map<string, number>();
  groups.forEach((g, i) => {
    const turnId = turnOf(g);
    const held = last.get(turnId);
    if (held === undefined || !isNotice(g) || isNotice(groups[held])) last.set(turnId, i);
  });
  return new Set(last.values());
}

/**
 * The rows for a run of blocks and activity lines. `top` is the transcript's own rows, not the steps inside an
 * activity line: only there does a long run of tool calls fold into one line, do maps get drawn (the steps inside an
 * opened line would draw them a second time) and does a finished turn with no answer get its stats line.
 */
function rowsOf(rows: (Block | Activity)[], ctx: Context, top: boolean): TranscriptRow[] {
  const groups = groupRows(rows);
  const anchors = top ? lineAnchors(groups) : new Set<number>();
  return groups.flatMap((g, i) => {
    const turnId = turnOf(g);
    // A turn that ended on a decline has no line of its own: the card's "Declined" is its last word. One that
    // answered before the decline still has its stats, in that answer's row.
    const own =
      anchors.has(i) && !ctx.statsAnswers.has(turnId) && !ctx.declined.has(turnId)
        ? finishedStats(ctx, turnId)
        : undefined;
    const line: TranscriptRow[] = own ? [{ kind: 'turn-stats', id: `turn-stats:${turnId}`, turnId, stats: own }] : [];
    return [...groupRowsFor(g, ctx, top), ...line];
  });
}

/** The rows one group becomes: a tool group, an activity line and its maps, or a block. */
function groupRowsFor(g: Group, ctx: Context, top: boolean): TranscriptRow[] {
  if (Array.isArray(g)) return [toolsRow(g, ctx, top)];
  if (g.kind === 'activity') return [activityRow(g, ctx), ...mapRows(g)];
  // groupBlocks gathers every tool call into a group; a lone one here would be a group of one.
  if (g.kind === 'tool') return [toolsRow([g], ctx, top)];
  return [blockRow(g, ctx)];
}

/**
 * A group of tool calls. At the top, a long run folds into one line (foldRun), and each piece carries the maps of its
 * calls; turnMaps chooses, so a map whose places are all on another map beside it is drawn once.
 */
function toolsRow(calls: ToolBlock[], ctx: Context, top: boolean): ToolsRow {
  const shown = new Map(top ? turnMaps(calls).map((m) => [m.id, m]) : []);
  const mapsOf = (of: ToolBlock[]) => of.flatMap((b) => shown.get(b.id) ?? []);
  const pieces = (top ? foldRun(calls) : calls.map((call) => ({ kind: 'call' as const, call }))).map(
    (p): ToolPiece =>
      p.kind === 'calls'
        ? {
            kind: 'run',
            id: `run-${p.calls[0].id}`,
            words: deedsSentence(p.calls),
            time: runTime(p.calls),
            calls: p.calls.map((c) => toolCallRow(c, ctx)),
            maps: mapsOf(p.calls),
          }
        : { kind: 'call', call: toolCallRow(p.call, ctx), maps: mapsOf([p.call]) },
  );
  return { kind: 'tools', id: calls[0].id, turnId: turnOf(calls), pieces };
}

/** The time of a run of calls together, from those whose time is known; '' when none is. */
function runTime(calls: ToolBlock[]): string {
  const timed = calls.filter((c) => c.ms !== undefined);
  return timed.length ? toolTime(timed.reduce((sum, c) => sum + (c.ms ?? 0), 0)) : '';
}

/** One tool call's line. Only the newest call can open to the full output the store keeps. */
function toolCallRow(block: ToolBlock, ctx: Context): ToolCallRow {
  const output = block.id === ctx.lastToolId ? ctx.lastOutput : undefined;
  const detail = block.state === 'running' ? (block.progress ?? 'running') : block.summary;
  return {
    id: block.id,
    name: block.name,
    label: block.label,
    state: block.state,
    verb: toolRowVerb(block.name, callPhase(block)),
    sayName: verbHidesName(block.name),
    detail,
    time: toolTime(block.ms),
    more: toolHasMore(block, detail, output) ? toolMore(block, detail, output) : undefined,
  };
}

/**
 * One turn's steps as a single line. Its phase is activityPhase's: only the newest turn's line, while a turn is live,
 * is anything but done. A turn that only thought opens straight to the thought: a "Thought" row inside would be a
 * second thing to open.
 */
function activityRow(activity: Activity, ctx: Context): ActivityRow {
  const phase = activityPhase(activity, ctx.live);
  const title =
    phase === 'running'
      ? { text: currentStep(activity.steps) }
      : phase === 'waiting'
        ? { text: 'Waiting for your answer' }
        : activitySummary(activity.steps);
  const only = activity.steps.length === 1 ? activity.steps[0] : undefined;
  return {
    kind: 'activity',
    id: activity.id,
    turnId: activity.turnId,
    firstStep: activity.steps[0].id,
    phase,
    title,
    ...(only?.kind === 'thinking' ? { thought: only.text, steps: [] } : { steps: rowsOf(activity.steps, ctx, false) }),
  };
}

/**
 * The maps a folded turn found, each a row after its activity line and so directly above the answer: the line is
 * closed, and a map hidden in it would never be seen.
 */
function mapRows(activity: Activity): MapRow[] {
  return turnMaps(activity.steps).map(({ id, map }) => ({
    kind: 'map',
    id: `map-${id}`,
    turnId: activity.turnId,
    map,
  }));
}

/** The row for a block that is not a tool call. */
function blockRow(block: Exclude<Block, ToolBlock>, ctx: Context): TranscriptRow {
  const { id, turnId } = block;
  switch (block.kind) {
    case 'user':
      return { kind: 'user', id, turnId, block, ...sentWith(ctx, id) };
    case 'assistant': {
      const stats = ctx.statsAnswers.get(turnId) === id ? finishedStats(ctx, turnId) : undefined;
      const sources = ctx.sources.get(id);
      return {
        kind: 'assistant',
        id,
        turnId,
        block,
        aside: ctx.asides.has(id),
        actions: hasActions(block),
        ...(stats ? { stats } : {}),
        ...(sources ? { sources } : {}),
      };
    }
    case 'thinking':
      return {
        kind: 'thinking',
        id,
        turnId,
        text: block.text,
        streaming: block.streaming,
        title: block.streaming ? 'Thinking…' : (thoughtWords(block.ms) ?? 'Thought'),
      };
    case 'plan':
      return { kind: 'plan', id, turnId, steps: block.steps };
    case 'notice':
      return { kind: 'notice', id, turnId, tone: block.tone ?? 'warn', text: block.text };
    case 'compaction':
      return { kind: 'compaction', id, turnId, tone: 'info', text: compactionLine(block.state, block.before) };
    case 'escalation':
      return {
        kind: 'escalation',
        id,
        turnId,
        tone: 'warn',
        text: `Switched from ${block.from} to ${block.to}: ${block.reason}.`,
      };
    case 'approval':
      return { kind: 'approval', id, turnId, block, focused: id === ctx.waiting };
  }
}

function sentWith(ctx: Context, id: string): { sent?: string[] } {
  const sent = ctx.input.sentImages?.get(id);
  return sent ? { sent } : {};
}

/** What a turn's stats show once it has finished; nothing while it runs, or for a turn the page has no stats for. */
function finishedStats(ctx: Context, turnId: string): StatsView | undefined {
  const stats = ctx.input.stats?.[turnId];
  if (!stats || !turnFinished(stats)) return undefined;
  return statsView(stats, ctx.input.turnModels?.[turnId], {
    first: turnId === ctx.firstTurn,
    models: ctx.input.models,
  });
}

/**
 * A turn that ended done, so its numbers are final. As in the terminal, which draws its line only after a turn that
 * finished, a running, interrupted or failed turn has none.
 */
export const turnFinished = (t: TurnStats) => t.outcome === 'done';

/**
 * How long a tool call or a run of them took: milliseconds under a second, then as every time on the page is written,
 * with a space before the unit ("23 ms", "4.2 s", "1 min 15 s").
 */
export const toolTime = (ms: number | undefined): string =>
  ms === undefined ? '' : ms < 1000 ? `${ms} ms` : duration(ms / 1000, 'spaced');

/** Longest label and detail a row shows whole on a desktop; past these the line is cut and the panel has the rest. */
export const LABEL_FITS = 48;
export const DETAIL_FITS = 40;

const isMine = (block: { name: string; label: string }, output: LastOutput | undefined): output is LastOutput =>
  output !== undefined && output.name === block.name && output.label === block.label;

/**
 * Whether opening a tool row would show anything the row does not: its full output (the newest tool only), or a
 * label or detail too long for the line. A row with nothing more is drawn without a caret and does not open.
 */
export function toolHasMore(
  block: { name: string; label: string },
  detail: string | undefined,
  output: LastOutput | undefined,
): boolean {
  if (isMine(block, output) && output.text) return true;
  if (block.label.length > LABEL_FITS) return true;
  return detail !== undefined && (detail.length > DETAIL_FITS || detail.includes('\n'));
}

/** What a tool row shows when opened: the full call, what it reported, and the newest result when it is this one. */
function toolMore(block: ToolBlock, detail: string | undefined, output: LastOutput | undefined): string {
  const lines = [`${block.name} ${block.label}`];
  if (detail) lines.push(detail);
  return isMine(block, output) ? `${lines.join('\n')}\n\n${output.text}` : lines.join('\n');
}

/**
 * The line for a compaction. `before` is the share of the usable context that was in use when the summary started
 * (0.867, or above 1 for a context that overflowed), so it is said as the terminal says it: a percentage, never a
 * count of tokens. A finished compaction with no share says only that it happened.
 */
function compactionLine(state: 'running' | 'done', before: number | undefined): string {
  if (state === 'running') return 'Making room: summarising the earlier conversation…';
  const share = before !== undefined && Number.isFinite(before) && before > 0 ? Math.round(before * 100) : undefined;
  const was = share === undefined ? '' : ` The context was ${share}% full.`;
  return `Summarised the earlier conversation.${was}`;
}
