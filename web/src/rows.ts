import type { Block, NoticeTone } from '../../src/interaction/blocks';
import { callLabel } from '../../src/interaction/calllabel';
import { type CardDisplay, cardPlacement, type MergedCard } from '../../src/interaction/card';
import { type Source, sourcesForAnswer } from '../../src/interaction/citations';
import type { FinanceDisplay } from '../../src/interaction/finance';
import type { MapDisplay } from '../../src/interaction/map';
import type { ModelChoice } from '../../src/interaction/models';
import { READING_LABEL, type Reading } from '../../src/interaction/reading';
import type { TurnStats, TurnStatsState } from '../../src/interaction/turnstats';
import type { WeatherDisplay } from '../../src/interaction/weather';
import { countOf } from '../../src/util/count';
import { duration } from '../../src/util/duration';
import { withoutReversal } from '../../src/util/text';
import {
  type Activity,
  activityPhase,
  activitySummary,
  asideIds,
  callPhase,
  currentStep,
  type Draft,
  deedsSentence,
  echoesPlan,
  foldActivity,
  foldRun,
  foldsActivity,
  namesWhole,
  type RunStep,
  type ShownImage,
  type Step,
  type TurnEffect,
  type TurnFinance,
  type TurnImage,
  type TurnMap,
  type TurnWeather,
  thoughtWords,
  toolRowVerb,
  turnCards,
  turnEffects,
  turnFinances,
  turnImages,
  turnMap,
  turnWeathers,
  verbHidesName,
  wasStopped,
} from './activity';
import type { DiffScope } from './diffpane';
import { isMode, showsProject } from './pickers';
import { type FileChange, type StepKind, stepKind, turnChanges } from './steps';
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
 * information and a switch of model always is, or information, which a routine notice and a compaction are, or the
 * accent, for news that is not a problem (a conversation reopened from its last save).
 */
export type LineTone = 'warn' | NoticeTone;

/** The owner's message, with the images this page sent with it. */
export interface UserRow {
  kind: 'user';
  id: string;
  turnId: string;
  block: UserBlock;
  sent?: string[];
}

/**
 * One of quail's replies. `actions` says it has the row under it (finished, with words: see hasActions; an aside
 * inside a folded run has none); `aside` that it is an aside before a tool call, whose row has Copy alone; `stats`
 * the turn's stats when this answer carries them.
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

/** What a notice is about, when it draws that topic's icon (thinking's brain) in place of its tone's mark. */
export type NoticeTopic = NonNullable<Extract<Block, { kind: 'notice' }>['topic']>;

/**
 * A line quail adds to the conversation: a notice, a compaction or a switch of model, in its tone. A notice may carry
 * its topic's icon, and a chip: a short label drawn in place of the line, with `text` behind it.
 */
export interface SystemRow {
  kind: 'notice' | 'compaction' | 'escalation';
  id: string;
  turnId: string;
  tone: LineTone;
  text: string;
  topic?: NoticeTopic;
  chip?: string;
}

/** An approval card; `focused` for the one still waiting for an answer, which takes focus. */
export interface ApprovalRow {
  kind: 'approval';
  id: string;
  turnId: string;
  block: ApprovalBlock;
  focused: boolean;
}

/** The Markdown a slash command printed, where it was printed. */
export interface OutputRow {
  kind: 'output';
  id: string;
  turnId: string;
  markdown: string;
  /** The job of the picture /image asked for (Block.drawing). */
  drawing?: string;
}

/**
 * The card a tool row opens to in place of its text: a search's matches, a compiler's problems, a command's table or
 * JSON. `output` is the text it stands in for, while the page holds it (RowsInput.cardOutputs). `changes` are the files
 * the turn changed, on a card that names files: a path among them opens in the Changes pane.
 */
export interface DetailCard {
  card: CardDisplay;
  /** The call and what it reported, for one the row cuts short: written above the card, without the output. */
  call?: string;
  output?: string;
  changes?: TurnChanges;
}

/** One tool call's line, worded and timed. */
export interface ToolCallRow {
  id: string;
  name: string;
  label: string;
  /** The block's, or 'stopped' for one the owner stopped (wasStopped), which is no failure and is not drawn as one. */
  state: ToolBlock['state'] | 'stopped';
  /** What it does, which gives its mark on the turn's timeline an icon and a colour (stepKind). */
  kind: StepKind;
  /**
   * It runs while an approval of its turn has no answer: a command the sandbox stopped, which asks to run again
   * outside it, or a subagent asking for one of its own calls. Its mark is filled, as a running step's is.
   */
  waiting: boolean;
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
  /** The card opening the row shows instead of `more`. */
  detailCard?: DetailCard;
}

/** A step inside a folded run, in its order: a tool call's row, or an aside drawn as one (with no row under it). */
export type RunStepRow = { kind: 'call'; call: ToolCallRow } | { kind: 'aside'; answer: AnswerRow };

/**
 * A piece of a run of tool calls: one call, or (work) a run folded into one line (foldRun), whose words and
 * time are its calls' and which opens to its steps, the asides among them included. A run's `stepKind` is its calls'
 * when they are all one kind (three reads draw a file in the line's ring), else `other`. Each carries the map of its
 * calls, their weather, finance and display cards and the pictures they showed, drawn after it.
 */
export type ToolPiece =
  | {
      kind: 'call';
      call: ToolCallRow;
      map?: TurnMap;
      weathers: TurnWeather[];
      finances: TurnFinance[];
      cards: MergedCard[];
      images: TurnImage[];
      effects: TurnEffect[];
    }
  | {
      kind: 'run';
      id: string;
      stepKind: StepKind;
      words: string;
      time: string;
      steps: RunStepRow[];
      map?: TurnMap;
      weathers: TurnWeather[];
      finances: TurnFinance[];
      cards: MergedCard[];
      images: TurnImage[];
      effects: TurnEffect[];
    };

/**
 * The files a turn changed, under its last group of steps (work) or its activity line (code), and the Changes pane's scope that holds
 * them: the last turn's for the newest turn, the session's for an earlier one.
 */
export interface TurnChanges {
  files: FileChange[];
  scope: DiffScope;
}

/**
 * Tool calls drawn as one group: a run of calls, or the calls of a run between the asides it keeps on their own
 * rows. Its id is its first call's. The turn's last group carries the files the turn changed, in a mode with a
 * Changes pane.
 */
export interface ToolsRow {
  kind: 'tools';
  id: string;
  turnId: string;
  pieces: ToolPiece[];
  changes?: TurnChanges;
}

/**
 * One turn's steps folded into one line (chat, ask and code). `title` is what the closed line says in its phase: the step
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
  /**
   * `whole`: the text names what runs (namesWhole), so it is drawn in the order that is written. `reading`: how far the
   * model has read, for the bar after the words.
   */
  title: { text: string; failed?: string; unrun?: string; whole?: boolean; reading?: Reading };
  thought?: string;
  steps: TranscriptRow[];
  /** The files the turn changed, in a mode with a Changes pane: chips under the line, as under a run's steps. */
  changes?: TurnChanges;
}

/** A map a folded turn found, on a row of its own after its activity line and so above the answer. */
export interface MapRow {
  kind: 'map';
  id: string;
  turnId: string;
  map: MapDisplay;
}

/**
 * A forecast a folded turn fetched, on a row of its own after its map and so above the answer. `toolId` is the call's
 * block, which says whether the card arrived live.
 */
export interface WeatherRow {
  kind: 'weather';
  id: string;
  turnId: string;
  toolId: string;
  weather: WeatherDisplay;
}

/** The prices or the company a folded turn looked up, on a row of its own after its weather and so above the answer. */
export interface FinanceRow {
  kind: 'finance';
  id: string;
  turnId: string;
  /** The call's block, which says whether the card arrived live. */
  toolId: string;
  finance: FinanceDisplay;
}

/** A display card of a folded turn (turnCards), on a row of its own after its finance cards and so above the answer. */
export interface CardRow {
  kind: 'card';
  id: string;
  turnId: string;
  /** The first call it came from, whose block says whether the card arrived live. */
  toolId: string;
  card: MergedCard['card'];
}

/** The pictures a folded turn's tools showed, on a row of their own after its activity line and so above the answer. */
export interface ImagesRow {
  kind: 'images';
  id: string;
  turnId: string;
  images: ShownImage[];
}

/**
 * What a folded turn's call did for the owner, on a row of its own after its pictures and so above the answer: what came
 * of it, and its Undo. `toolId` is the call's block.
 */
export interface EffectRow {
  kind: 'effect';
  id: string;
  turnId: string;
  toolId: string;
  effect: number;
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
  | OutputRow
  | ToolsRow
  | ActivityRow
  | MapRow
  | WeatherRow
  | FinanceRow
  | CardRow
  | ImagesRow
  | EffectRow
  | TurnStatsRow;

/**
 * A piece of the transcript as the page lays it out. An exchange is the owner's message and quail's turn answering
 * it: the message stands alone, after a divider with its time (`divider`, when it was said) when it starts a later
 * exchange after a pause (DIVIDER_GAP_MS); the turn is every row after it up to the next message, its thoughts, steps, approvals and notices
 * included, which the page sets on one tint. The rows before the first message (a notice at the start) answer no
 * message, so they are the `opening`, on the page and not on a tint.
 *
 * `tail` marks the part that ends with the busy line or the hatch: the newest turn, which the page draws them in.
 */
export type TranscriptPart =
  | { kind: 'message'; row: UserRow; divider?: number }
  | {
      kind: 'turn';
      /**
       * The turn's key: the message it answers. A turn's first row can change while it runs (a held aside folds into
       * its run once the turn ends), and a key taken from it would draw every row of the turn afresh then, closing
       * what the owner had opened.
       */
      id: string;
      rows: TranscriptRow[];
      tail?: true;
    }
  | { kind: 'opening'; rows: TranscriptRow[]; tail?: true };

/** What the rows are worked out from. */
export interface RowsInput {
  blocks: Block[];
  /** The conversation's mode: chat, ask and code fold each turn's steps into one line (foldsActivity). */
  mode: string;
  /** A turn is running (the phase is anything but idle): the newest turn's line may be, and its asides are steps. */
  live: boolean;
  /** The tool call the model is writing now: the running line names it. */
  draft?: Draft;
  /** How far the model has read a long prompt: the running line says so, with a bar. */
  reading?: Reading;
  /** How each turn performed: a finished turn's answer gets its stats. Left out, no turn has them. */
  stats?: TurnStatsState['turns'];
  /** The model each finished turn used, which leads its stats. */
  turnModels?: Readonly<Record<string, string>>;
  /** The page's model catalogue, which names a model in the stats as the model buttons name it. */
  models?: readonly Pick<ModelChoice, 'id' | 'name'>[];
  /** The newest tool result in full: the newest tool row it belongs to opens to it. */
  lastOutput?: LastOutput;
  /** What each call with a card in its row printed, by its block's id (ConversationState.cardOutputs). */
  cardOutputs?: Readonly<Record<string, string>>;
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
  /** The turns with an approval that has no answer yet. */
  asking: ReadonlySet<string>;
  statsAnswers: ReadonlyMap<string, string>;
  /** Each answer's sources, by the answer's id; an answer with none is absent. */
  sources: ReadonlyMap<string, Source[]>;
  declined: ReadonlySet<string>;
  /** The one map each turn shows (turnMap), by the turn's id; a turn that found no place is absent. */
  maps: ReadonlyMap<string, TurnMap>;
  /** The display cards each turn shows (turnCards), by the turn's id; a turn with none is absent. */
  cards: ReadonlyMap<string, MergedCard[]>;
  /** The files each turn changed (changesOf), in a mode with a Changes pane; a turn that changed none is absent. */
  changes: ReadonlyMap<string, TurnChanges>;
  firstTurn?: string;
  input: RowsInput;
}

/**
 * The transcript's rows, in order. In chat, ask and code each turn's steps fold into an activity line, with the map the
 * turn found as a row after it; in work every step is a row, and a long run of tool calls, with the asides
 * said between them, folds into one line. A finished turn's stats go in its answer's row, or on a line of their own
 * when it has none. In code and work, which have a Changes pane, a turn's activity line (code) or last group of steps (work) carries the files the
 * turn changed (withChanges).
 */
export function transcriptRows(input: RowsInput): TranscriptRow[] {
  const { blocks, live } = input;
  const asides = asideIds(blocks, live);
  const calls = callsByTurn(blocks);
  const changes = isMode(input.mode) && showsProject(input.mode) ? changesOf(calls, blocks.at(-1)?.turnId) : new Map();
  const ctx: Context = {
    live,
    asides,
    lastToolId: blocks.findLast((b) => b.kind === 'tool')?.id,
    lastOutput: input.lastOutput,
    waiting: blocks.findLast((b) => b.kind === 'approval' && b.answer === undefined)?.id,
    asking: new Set(blocks.flatMap((b) => (b.kind === 'approval' && b.answer === undefined ? [b.turnId] : []))),
    statsAnswers: statsAnswers(blocks, asides),
    sources: answerSources(blocks),
    declined: declinedTurns(blocks),
    maps: byTurn(calls, turnMap),
    cards: byTurn(calls, (steps) => {
      const cards = turnCards(steps);
      return cards.length > 0 ? cards : undefined;
    }),
    changes,
    // The first message's turn: a notice can come before it, on a turn of its own.
    firstTurn: blocks.find((b) => b.kind === 'user')?.turnId,
    input,
  };
  const rows = rowsOf(foldsActivity(input.mode) ? foldActivity(blocks, live) : blocks, ctx, true);
  return withChanges(rows, changes);
}

/**
 * The rows without the approvals the composer's dock is drawing (useApprovalDock), at the transcript's own level and
 * among a folded turn's steps: one answered there stays there until its buttons have folded away.
 */
export function withoutDocked(rows: TranscriptRow[], docked: ReadonlySet<string> | undefined): TranscriptRow[] {
  if (!docked?.size) return rows;
  const kept = (row: TranscriptRow) => !(row.kind === 'approval' && docked.has(row.id));
  return rows
    .filter(kept)
    .map((row) =>
      row.kind === 'activity' && !row.steps.every(kept) ? { ...row, steps: row.steps.filter(kept) } : row,
    );
}

/**
 * The files each turn changed (turnChanges), by the turn's id. The newest turn's open the Changes pane's last turn,
 * which is the changes since that turn started; an earlier turn's change is in the session's.
 */
const changesOf = (calls: ReadonlyMap<string, ToolBlock[]>, newest: string | undefined): Map<string, TurnChanges> =>
  byTurn(calls, (steps, turnId) => {
    const files = turnChanges(steps);
    return files.length > 0 ? { files, scope: turnId === newest ? 'turn' : 'session' } : undefined;
  });

/**
 * The rows with each turn's last group of tool steps carrying the files the turn changed, so its chips sit under the
 * turn's steps however many groups its asides split them into.
 */
function withChanges(rows: TranscriptRow[], changes: ReadonlyMap<string, TurnChanges>): TranscriptRow[] {
  if (changes.size === 0) return rows;
  const last = new Map<string, number>();
  rows.forEach((row, i) => {
    if (row.kind === 'tools' || row.kind === 'activity') last.set(row.turnId, i);
  });
  return rows.map((row, i) => {
    if ((row.kind !== 'tools' && row.kind !== 'activity') || last.get(row.turnId) !== i) return row;
    const changed = changes.get(row.turnId);
    return changed ? { ...row, changes: changed } : row;
  });
}

/**
 * What `read` finds in each turn's calls, by the turn's id; a turn it finds nothing in is absent. It is read from the
 * whole turn, which an approval or a notice can part into groups.
 */
function byTurn<T>(
  calls: ReadonlyMap<string, ToolBlock[]>,
  read: (steps: ToolBlock[], turnId: string) => T | undefined,
): Map<string, T> {
  const out = new Map<string, T>();
  for (const [turnId, steps] of calls) {
    const found = read(steps, turnId);
    if (found !== undefined) out.set(turnId, found);
  }
  return out;
}

/** Each turn's tool calls, in order, from one pass over the blocks: this runs on every render of a long transcript. */
function callsByTurn(blocks: readonly Block[]): Map<string, ToolBlock[]> {
  const byTurn = new Map<string, ToolBlock[]>();
  for (const b of blocks) {
    if (b.kind !== 'tool' || b.turnId === undefined) continue;
    const list = byTurn.get(b.turnId);
    if (list) list.push(b);
    else byTurn.set(b.turnId, [b]);
  }
  return byTurn;
}

/**
 * How long the conversation must have been quiet before a message gets a divider with its time: more than this,
 * measured from the last message with a time, the owner's or quail's. A back-and-forth inside it reads as one sitting,
 * and a divider before every exchange of it was noise.
 */
export const DIVIDER_GAP_MS = 15 * 60_000;

/** When a row's message was said, for a row that is a message with a time. */
function rowTime(row: TranscriptRow): number | undefined {
  return row.kind === 'user' || row.kind === 'assistant' ? row.block.at : undefined;
}

/**
 * The divider a message at `at` gets after a conversation last active at `last`: none for the first message, none
 * for a message with no time, and none within DIVIDER_GAP_MS. A message after rows with no time (a save from before
 * quail kept them) gets one, since how long it waited is unknown.
 */
function dividerAt(at: number | undefined, last: number | undefined, first: boolean): number | undefined {
  if (first || at === undefined) return undefined;
  if (last !== undefined && at - last <= DIVIDER_GAP_MS) return undefined;
  return at;
}

/**
 * The rows grouped into the owner's messages and quail's turns, in order (see TranscriptPart). Two messages with
 * nothing between them have no turn between them; a message with no time, from a save that kept none, has no
 * divider, since none is made up.
 *
 * With `tail` (quail is working, or has just hatched), the newest turn ends with it. A message with no turn after it
 * gets one of the tail alone, under the key its rows will have, so the band is there from the moment the message is
 * sent and the rows that come land in it without drawing it afresh.
 */
export function transcriptParts(rows: readonly TranscriptRow[], o: { tail?: boolean } = {}): TranscriptPart[] {
  const parts: TranscriptPart[] = [];
  let messages = 0;
  let lastSaid: number | undefined;
  for (const row of rows) {
    const at = rowTime(row);
    if (row.kind === 'user') {
      const divider = dividerAt(at, lastSaid, messages++ === 0);
      parts.push(divider === undefined ? { kind: 'message', row } : { kind: 'message', row, divider });
      if (at !== undefined) lastSaid = at;
      continue;
    }
    if (at !== undefined) lastSaid = at;
    const last = parts.at(-1);
    if (last?.kind === 'message') parts.push({ kind: 'turn', id: turnKey(last.row), rows: [row] });
    else if (last) last.rows.push(row);
    else parts.push({ kind: 'opening', rows: [row] });
  }
  if (!o.tail) return parts;
  const last = parts.at(-1);
  if (last === undefined) parts.push({ kind: 'opening', rows: [], tail: true });
  else if (last.kind === 'message') parts.push({ kind: 'turn', id: turnKey(last.row), rows: [], tail: true });
  else last.tail = true;
  return parts;
}

/** The key of the turn that answers a message. */
const turnKey = (message: UserRow): string => `turn:${message.id}`;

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

/** A run of tool calls, and in code and work the asides said between them (see groupBlocks). */
type Run = (ToolBlock | Reply)[];

/**
 * The transcript's blocks with each run of tool calls gathered into one group, as the Mac app draws them: a turn that
 * reads six files is one card of six lines, not six cards. Two blocks have nothing to draw and are left out, so they
 * neither leave an empty row nor part the tool calls either side of them:
 *
 * - a reply with no words (a step that only called tools), whose row would leave a gap under the message before it;
 * - a call of the plan tool that only echoes the plan list drawn for its turn (see echoesPlan). A folded transcript
 *   has left these out already, so here `blocks` is the whole transcript, which holds the turn's list.
 *
 * The replies in `asides` (code and work's own rows) do not part a run either: the local model narrates before
 * nearly every pair of calls, and a run cut at each aside would never be long enough to fold. An aside joins a run
 * only when a call follows it there; one that ends a run is a row of its own after it, and an answer always is.
 */
export function groupBlocks(blocks: Block[], asides: ReadonlySet<string> = new Set()): (Block | Run)[] {
  const out: (Block | Run)[] = [];
  /** Ends the open run: the asides at its end, which no call followed, go back to being rows. */
  const close = () => {
    const last = out.at(-1);
    if (!Array.isArray(last)) return;
    const end = last.findLastIndex((b) => b.kind === 'tool') + 1;
    const loose = last.splice(end);
    if (last.length === 0) out.pop();
    out.push(...loose);
  };
  for (const block of blocks) {
    if (block.kind === 'assistant' && block.text.trim() === '') continue;
    if (echoesPlan(block, blocks)) continue;
    const joins = block.kind === 'tool' || (block.kind === 'assistant' && asides.has(block.id));
    if (!joins) {
      close();
      out.push(block);
      continue;
    }
    const last = out.at(-1);
    if (Array.isArray(last)) last.push(block);
    else out.push([block]);
  }
  close();
  return out;
}

type Group = Block | Run | Activity;

/**
 * groupBlocks for rows that may hold activity lines: each line stands alone, and the blocks between are grouped, the
 * asides in `asides` with the calls they come before.
 */
function groupRows(rows: (Block | Activity)[], asides: ReadonlySet<string>): Group[] {
  const out: Group[] = [];
  let run: Block[] = [];
  const flush = () => {
    out.push(...groupBlocks(run, asides));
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
/** A notice or a command's output: it can come after the turn it stands in is over, and is no part of its answer. */
const isNotice = (g: Group) => !Array.isArray(g) && (g.kind === 'notice' || g.kind === 'output');

/**
 * The groups a turn's own stats line goes after, for a turn with no answer row to carry them: each turn's last group
 * that is not a notice or a command's output. The engine can send a notice after the turn has ended (what it remembered, a conversation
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
 * activity line: only there does a long run of tool calls fold into one line with its asides, does a turn's map get
 * drawn (the steps inside an opened line would draw it a second time) and does a finished turn with no answer get its
 * stats line.
 */
function rowsOf(rows: (Block | Activity)[], ctx: Context, top: boolean): TranscriptRow[] {
  const groups = groupRows(rows, top ? ctx.asides : new Set());
  const anchors = top ? lineAnchors(groups) : new Set<number>();
  const held = top ? heldRun(groups, ctx) : -1;
  return groups.flatMap((g, i) => {
    const turnId = turnOf(g);
    // A turn that ended on a decline has no line of its own: the card's "Declined" is its last word. One that
    // answered before the decline still has its stats, in that answer's row.
    const own =
      anchors.has(i) && !ctx.statsAnswers.has(turnId) && !ctx.declined.has(turnId)
        ? finishedStats(ctx, turnId)
        : undefined;
    const line: TranscriptRow[] = own ? [{ kind: 'turn-stats', id: `turn-stats:${turnId}`, turnId, stats: own }] : [];
    return [...groupRowsFor(g, ctx, top, i === held), ...line];
  });
}

/**
 * The index of the run whose newest aside stays out of its fold (see foldRun), or -1: while a turn runs, the newest
 * run of the transcript when it is that turn's, so the owner still reads what quail is doing now. Not when an aside
 * follows the run on its own row (one whose call has yet to arrive): that one already says it.
 */
function heldRun(groups: readonly Group[], ctx: Context): number {
  const i = groups.findLastIndex((g) => Array.isArray(g));
  if (!ctx.live || i < 0) return -1;
  const turnNow = turnOf(groups[groups.length - 1]);
  const asideAfter = groups.slice(i + 1).some((g) => !Array.isArray(g) && ctx.asides.has(g.id));
  return turnOf(groups[i]) === turnNow && !asideAfter ? i : -1;
}

/** The rows one group becomes: a run's rows, an activity line with its map, its cards and its pictures, or a block. */
function groupRowsFor(g: Group, ctx: Context, top: boolean, held: boolean): TranscriptRow[] {
  if (Array.isArray(g)) return runRows(g, ctx, top, held);
  if (g.kind === 'activity')
    return [
      activityRow(g, ctx),
      ...mapRows(g, ctx),
      ...weatherRows(g),
      ...financeRows(g),
      ...cardRows(g, ctx),
      ...imageRows(g),
      ...effectRows(g),
    ];
  // groupBlocks gathers every tool call into a group; a lone one here would be a group of one.
  if (g.kind === 'tool') return runRows([g], ctx, top, false);
  return [blockRow(g, ctx)];
}

/**
 * The rows of a run of tool calls and the asides between them. At the top, a long run folds into one line
 * (foldRun), and the piece with the call that found the turn's one map (ctx.maps) carries it. The calls and the line
 * are drawn as groups of tools, and an aside left on its own row (in a run too short to fold, or held out while the
 * turn runs) is the row it would be with no run around it, so a run that does not fold draws exactly as its blocks
 * would one by one.
 */
function runRows(run: Run, ctx: Context, top: boolean, held: boolean): TranscriptRow[] {
  const calls = run.filter((b) => b.kind === 'tool');
  const shown = top ? ctx.maps.get(turnOf(run)) : undefined;
  const mapOf = (of: readonly RunStep[]) => (of.some((b) => b.id === shown?.id) ? shown : undefined);
  const forecasts = new Map(top ? turnWeathers(calls).map((w) => [w.id, w]) : []);
  const weathersOf = (of: readonly RunStep[]) => of.flatMap((b) => forecasts.get(b.id) ?? []);
  const prices = new Map(top ? turnFinances(calls).map((f) => [f.id, f]) : []);
  const financesOf = (of: readonly RunStep[]) => of.flatMap((b) => prices.get(b.id) ?? []);
  const cardsOf = (of: readonly RunStep[]) => (top ? cardsFrom(of, turnOf(run), ctx) : []);
  const pictures = new Map(top ? turnImages(calls).map((m) => [m.id, m]) : []);
  const imagesOf = (of: readonly RunStep[]) => of.flatMap((b) => pictures.get(b.id) ?? []);
  const acts = new Map(top ? turnEffects(calls).map((e) => [e.id, e]) : []);
  const effectsOf = (of: readonly RunStep[]) => of.flatMap((b) => acts.get(b.id) ?? []);
  const out: TranscriptRow[] = [];
  let pieces: ToolPiece[] = [];
  const flush = () => {
    if (pieces.length > 0) out.push(toolsRow(pieces, turnOf(run)));
    pieces = [];
  };
  const all = top ? foldRun(run, held) : run.map((step) => ({ kind: 'step' as const, step }));
  const callPiece = (call: ToolBlock): ToolPiece => ({
    kind: 'call',
    call: toolCallRow(call, ctx),
    map: mapOf([call]),
    weathers: weathersOf([call]),
    finances: financesOf([call]),
    cards: cardsOf([call]),
    images: imagesOf([call]),
    effects: effectsOf([call]),
  });
  for (const p of all) {
    if (p.kind === 'fold')
      pieces.push(
        foldPiece(p.steps, ctx, {
          map: mapOf(p.steps),
          weathers: weathersOf(p.steps),
          finances: financesOf(p.steps),
          cards: cardsOf(p.steps),
          images: imagesOf(p.steps),
          effects: effectsOf(p.steps),
        }),
      );
    else if (p.step.kind === 'tool') pieces.push(callPiece(p.step));
    else {
      flush();
      out.push(blockRow(p.step, ctx));
    }
  }
  flush();
  return out;
}

/** A group of tool pieces, keyed by its first call (a run's line folds two at least), as one row of its turn. */
function toolsRow(pieces: ToolPiece[], turnId: string): ToolsRow {
  const [first] = pieces;
  const id = first.kind === 'call' ? first.call.id : (first.steps.find((s) => s.kind === 'call')?.call.id ?? first.id);
  return { kind: 'tools', id, turnId, pieces };
}

/**
 * A run folded into one line: what its calls did and how long they took together, opening to its steps. An aside in
 * it has no row of buttons under it: one under every aside would stand between the tool rows it explains. Its id is
 * its first call's, never an aside's: a leading aside joins the line only once it is no longer held out (see
 * foldRun), and a line keyed by it would be remounted then, closing it under the owner.
 */
function foldPiece(
  steps: RunStep[],
  ctx: Context,
  shown: Pick<ToolPiece, 'map' | 'weathers' | 'finances' | 'cards' | 'images' | 'effects'>,
): ToolPiece {
  const calls = steps.filter((s) => s.kind === 'tool');
  return {
    kind: 'run',
    id: `run-${calls[0].id}`,
    stepKind: oneKind(calls.map((c) => stepKind(c.name))),
    words: deedsSentence(calls),
    time: runTime(calls),
    steps: steps.map(
      (s): RunStepRow =>
        s.kind === 'tool'
          ? { kind: 'call', call: toolCallRow(s, ctx) }
          : { kind: 'aside', answer: { ...answerRow(s, ctx), actions: false } },
    ),
    ...shown,
  };
}

/** The kind all of `kinds` are, or `other` when they differ. */
const oneKind = (kinds: StepKind[]): StepKind => (kinds.every((k) => k === kinds[0]) ? kinds[0] : 'other');

/** The time of a run of calls together, from those whose time is known; '' when none is. */
function runTime(calls: ToolBlock[]): string {
  const timed = calls.filter((c) => c.ms !== undefined);
  return timed.length ? toolTime(timed.reduce((sum, c) => sum + (c.ms ?? 0), 0)) : '';
}

/** One tool call's line. Only the newest call can open to the full output the store keeps. */
function toolCallRow(block: ToolBlock, ctx: Context): ToolCallRow {
  const output = block.id === ctx.lastToolId ? ctx.lastOutput : undefined;
  const stopped = wasStopped(block);
  const reported =
    block.state === 'running'
      ? (block.progress ?? 'running')
      : stopped
        ? block.summary?.replace(/^interrupted/, 'stopped')
        : summaryOf(block);
  const detail = reported === undefined ? undefined : withoutReversal(reported);
  return {
    id: block.id,
    name: block.name,
    label: callLabel(block.name, block.label),
    state: stopped ? 'stopped' : block.state,
    kind: stepKind(block.name),
    waiting: block.state === 'running' && ctx.asking.has(block.turnId),
    verb: toolRowVerb(block.name, callPhase(block), block.label),
    sayName: verbHidesName(block.name),
    detail,
    time: toolTime(block.ms),
    more: toolHasMore(block, detail, output) ? toolMore(block, detail, output) : undefined,
    ...detailCard(block, detail, ctx),
  };
}

/**
 * The card a call's row opens to (DetailCard), for one that belongs to the work and not the answer (cardPlacement).
 * With no `output` (the call printed nothing, or it came in a replay, which leaves the output out) the row has the
 * card alone: a button to show what the page does not have would open to nothing.
 */
function detailCard(block: ToolBlock, detail: string | undefined, ctx: Context): { detailCard?: DetailCard } {
  const { card } = block;
  if (!card || cardPlacement(card, block.name) !== 'detail') return {};
  const output = ctx.input.cardOutputs?.[block.id];
  const namesFiles = card.kind === 'matches' || card.kind === 'problems';
  const changes = namesFiles ? ctx.changes.get(block.turnId) : undefined;
  return {
    detailCard: {
      card,
      ...(toolHasMore(block, detail, undefined) ? { call: toolMore(block, detail, undefined) } : {}),
      ...(output ? { output } : {}),
      ...(changes ? { changes } : {}),
    },
  };
}

/** What a call reported. A search whose card says its count is only a floor must not have an exact one in its row. */
function summaryOf({ summary, card }: ToolBlock): string | undefined {
  const exact = summary !== undefined && /^\d+ \w+$/.test(summary);
  return card?.kind === 'matches' && card.partial && exact ? countOf(card.total, 'match', 'matches', true) : summary;
}

/**
 * One turn's steps as a single line. Its phase is activityPhase's: only the current line, while a turn is live, is
 * anything but done. A turn that only thought opens straight to the thought: a "Thought" row inside would be a
 * second thing to open.
 */
function activityRow(activity: Activity, ctx: Context): ActivityRow {
  const phase = activityPhase(activity, ctx.live);
  const title =
    phase === 'running'
      ? runningTitle(activity.steps, ctx.input)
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

/** What a running line says: how far the model has read while that takes long, or the step at work. */
function runningTitle(steps: Step[], { draft, reading }: RowsInput): ActivityRow['title'] {
  if (reading) return { text: READING_LABEL, reading };
  return { text: currentStep(steps, draft), ...(namesWhole(steps, draft) ? { whole: true } : {}) };
}

/**
 * The turn's map, a row after the activity line whose steps found it and so above the answer: the line is closed, and
 * a map hidden in it would never be seen.
 */
function mapRows(activity: Activity, ctx: Context): MapRow[] {
  const shown = ctx.maps.get(activity.turnId);
  if (!shown || !activity.steps.some((step) => step.id === shown.id)) return [];
  return [{ kind: 'map', id: `map-${shown.id}`, turnId: activity.turnId, map: shown.map }];
}

/** The forecasts a folded turn fetched, a card each, after its map and so above the answer, as the map is. */
function weatherRows(activity: Activity): WeatherRow[] {
  return turnWeathers(activity.steps).map(({ id, weather }) => ({
    kind: 'weather',
    id: `weather-${id}`,
    turnId: activity.turnId,
    toolId: id,
    weather,
  }));
}

/** The finance cards of a folded turn, one per call, after its weather and so above the answer. */
function financeRows(activity: Activity): FinanceRow[] {
  return turnFinances(activity.steps).map(({ id, finance }) => ({
    kind: 'finance',
    id: `finance-${id}`,
    turnId: activity.turnId,
    toolId: id,
    finance,
  }));
}

/** The turn's display cards that belong after some of its steps: those whose first call is among them. */
const cardsFrom = (steps: readonly (Step | RunStep)[], turnId: string, ctx: Context): MergedCard[] =>
  (ctx.cards.get(turnId) ?? []).filter(({ id }) => steps.some((step) => step.id === id));

/** The display cards of a folded turn, after its finance cards and so above the answer. */
function cardRows(activity: Activity, ctx: Context): CardRow[] {
  return cardsFrom(activity.steps, activity.turnId, ctx).map(({ id, card }) => ({
    kind: 'card',
    id: `card-${id}`,
    turnId: activity.turnId,
    toolId: id,
    card,
  }));
}

/** The pictures a folded turn showed, one row per call that showed any, after the map and so above the answer. */
function imageRows(activity: Activity): ImagesRow[] {
  return turnImages(activity.steps).map(({ id, images }) => ({
    kind: 'images',
    id: `images-${id}`,
    turnId: activity.turnId,
    images,
  }));
}

/** What a folded turn's calls did for the owner, a line each, after its pictures and so above the answer. */
function effectRows(activity: Activity): EffectRow[] {
  return turnEffects(activity.steps).map(({ id, effect }) => ({
    kind: 'effect',
    id: `effect-${id}`,
    turnId: activity.turnId,
    toolId: id,
    effect,
  }));
}

/** The row for a block that is not a tool call. */
function blockRow(block: Exclude<Block, ToolBlock>, ctx: Context): TranscriptRow {
  const { id, turnId } = block;
  switch (block.kind) {
    case 'user':
      return { kind: 'user', id, turnId, block, ...sentWith(ctx, id) };
    case 'assistant':
      return answerRow(block, ctx);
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
      return {
        kind: 'notice',
        id,
        turnId,
        tone: block.tone ?? 'warn',
        text: withoutReversal(block.text),
        ...(block.topic ? { topic: block.topic } : {}),
        ...(block.chip ? { chip: block.chip } : {}),
      };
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
    case 'output':
      return {
        kind: 'output',
        id,
        turnId,
        markdown: block.markdown,
        ...(block.drawing !== undefined && { drawing: block.drawing }),
      };
  }
}

/** One of quail's replies: an aside or the answer, with the turn's stats when it carries them and its sources. */
function answerRow(block: Reply, ctx: Context): AnswerRow {
  const { id, turnId } = block;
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
  if (callLabel(block.name, block.label).length > LABEL_FITS) return true;
  return detail !== undefined && (detail.length > DETAIL_FITS || detail.includes('\n'));
}

/** What a tool row shows when opened: the full call, what it reported, and the newest result when it is this one. */
function toolMore(block: ToolBlock, detail: string | undefined, output: LastOutput | undefined): string {
  const lines = [`${withoutReversal(block.name)} ${callLabel(block.name, block.label)}`];
  if (detail) lines.push(detail);
  return isMine(block, output) ? `${lines.join('\n')}\n\n${withoutReversal(output.text)}` : lines.join('\n');
}

/**
 * The line for a compaction. `before` is the share of the usable context that was in use when the summary started
 * (0.867, or above 1 for a context that overflowed), so it is said as the terminal says it: a percentage, never a
 * count of tokens. A finished compaction with no share says only that it happened.
 */
function compactionLine(state: 'running' | 'done', before: number | undefined): string {
  if (state === 'running') return 'Making room: summarizing the earlier conversation…';
  const share = before !== undefined && Number.isFinite(before) && before > 0 ? Math.round(before * 100) : undefined;
  const was = share === undefined ? '' : ` The context was ${share}% full.`;
  return `Summarized the earlier conversation.${was}`;
}
