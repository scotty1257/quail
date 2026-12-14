import { ChatMessage, ChatMessageBubble } from '@astryxdesign/core/Chat';
import { Collapsible } from '@astryxdesign/core/Collapsible';
import { StatusDot } from '@astryxdesign/core/StatusDot';
import { ChevronRight } from 'lucide-react';
import { Fragment, type ReactNode, type RefObject, useEffect, useId, useRef, useState } from 'react';
import { FRAME_MS } from '../../../src/art/motion';
import type { Block } from '../../../src/interaction/blocks';
import type { TurnStats, TurnStatsState } from '../../../src/interaction/turnstats';
import { duration } from '../../../src/util/duration';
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
  thoughtWords,
  toolRowVerb,
  turnMaps,
  verbHidesName,
} from '../activity';
import { type Arrivals, type Cut, type CutState, nextArrivals, nextCuts } from '../arrive';
import { Markdown } from '../markdown';
import { rememberedModels } from '../modelpicker';
import { FlowSpinner } from '../pixel/FlowSpinner';
import { useFrame, useReducedMotion } from '../pixel/frame';
import { Shimmer } from '../pixel/Shimmer';
import { Twinkle } from '../pixel/Twinkle';
import { declinedTurns, type StatsPart, type StatsView, statsAnswers, statsView } from '../turnfoot';
import { ApprovalCard, type SendAnswer } from './ApprovalCard';
import { MapView } from './MapView';
import { type MessageAction, MessageActions } from './MessageActions';
import { SentImages } from './SentImages';

type ToolBlock = Extract<Block, { kind: 'tool' }>;

/** A message: the owner's own words, or one of quail's replies. */
export type MessageBlock = Extract<Block, { kind: 'user' | 'assistant' }>;

/** The newest tool result in full, as the store keeps it. The last tool row it belongs to can expand to show it. */
export interface LastOutput {
  name: string;
  label: string;
  text: string;
}

export type { Answer } from './ApprovalCard';

/**
 * The transcript's rows with each run of tool calls folded into one group, as the Mac app draws them: a turn that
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

/** What the transcript needs to draw the row under a message; the same for every message. */
interface MessageRow {
  /** What a message offers after Copy (the Share menu today), given the message. */
  actionsFor?: (message: MessageBlock) => MessageAction[];
  /** The reader's clock and locale for the times; the browser's own when left out (the tests pass both). */
  now?: number;
  locale?: string;
  /** Where a refused copy is reported. */
  onError?: (message: string) => void;
}

/** What every row needs from the transcript, whether it is drawn at the top or inside an activity line. */
interface Drawing {
  onAnswer: SendAnswer;
  /** The conversation's working folder, which an approval card names. */
  folder?: string;
  /** The newest tool call, which can open to its full output. */
  lastToolId?: string;
  lastOutput?: LastOutput;
  /** The approval waiting for an answer, which takes focus. */
  waiting?: string;
  /** A turn is running, so the newest turn's activity line may be. */
  live: boolean;
  /** The message the owner last clicked, whose Copy button is lit. */
  marked?: string;
  /** The owner's message being edited in the composer, whose bubble is ringed. */
  editing?: string;
  /** The replies that are asides before a tool call: they get Copy and nothing else under them. */
  asides: ReadonlySet<string>;
  /** The images this page sent with a message, by the message's id; each is drawn as a button that opens it. */
  sentImages?: ReadonlyMap<string, string[]>;
  /** The blocks that arrived while the page watched live: their rows move into place (see nextArrivals). */
  arrived: Arrivals['arrived'];
  /** Names the live watch while the page has one, so a streaming answer's words fade in (see useArrivals). */
  watch?: string;
  /** Each turn's stats and model, for a finished turn's answer row; left out, no turn has them. */
  stats?: TurnStatsState['turns'];
  turnModels?: Readonly<Record<string, string>>;
  /** The answer whose row carries each turn's stats, by turn (see statsAnswers). */
  statsAnswers: ReadonlyMap<string, string>;
  /** The conversation's first turn, the owner's first message's, whose cache share is not coloured (see statsView). */
  firstTurn?: string;
  /** The turns that ended on a decline: they have no stats line of their own (see declinedTurns). */
  declined: ReadonlySet<string>;
  row: MessageRow;
}

export function Transcript({
  blocks,
  onAnswer,
  folder,
  lastOutput,
  fold = false,
  live = false,
  marked: startsMarked,
  sentImages,
  editing,
  session = '',
  caughtUp = false,
  stats,
  turnModels,
  actionsFor,
  now,
  locale,
  onError,
}: {
  blocks: Block[];
  onAnswer: SendAnswer;
  /** The conversation's working folder, which an approval card names; unknown, the cards name none. */
  folder?: string;
  lastOutput?: LastOutput;
  /**
   * Fold each turn's thoughts and tool calls into one activity line (chat and ask; see foldsActivity). Left out,
   * every step is a row, as code and work show them.
   */
  fold?: boolean;
  /** A turn is running: the newest turn's activity line names the step at work. */
  live?: boolean;
  /** The message that starts out marked; a click sets it from then on (the tests pass one). */
  marked?: string;
  sentImages?: Drawing['sentImages'];
  /** The owner's message being edited in the composer. */
  editing?: string;
  /** The conversation shown: what arrived live is told apart per conversation, whose block ids can be the same. */
  session?: string;
  /** The page has caught up with the conversation's replay (Conversations.caughtUp); until then nothing moves. */
  caughtUp?: boolean;
  /** How each turn performed (ConversationState.stats): a finished turn's answer gets its stats in its row. */
  stats?: TurnStatsState;
  /** The model each finished turn used, which leads its stats. */
  turnModels?: Readonly<Record<string, string>>;
} & MessageRow): ReactNode {
  const list = useRef<HTMLOListElement>(null);
  const [marked, setMarked] = useState(startsMarked);
  useEffect(() => (list.current ? markOnClick(list.current, setMarked) : undefined), []);
  const arrivals = useArrived(session, caughtUp, blocks);
  const asides = asideIds(blocks, live);
  const drawing: Drawing = {
    onAnswer,
    folder,
    lastToolId: blocks.findLast((b) => b.kind === 'tool')?.id,
    lastOutput,
    waiting: blocks.findLast((b) => b.kind === 'approval' && b.answer === undefined)?.id,
    live,
    marked,
    editing,
    asides,
    sentImages,
    arrived: arrivals.arrived,
    watch: arrivals.caughtUp ? `${session}#${arrivals.watch}` : undefined,
    stats: stats?.turns,
    turnModels,
    statsAnswers: statsAnswers(blocks, asides),
    // The first message's turn: a notice can come before it, on a turn of its own.
    firstTurn: blocks.find((b) => b.kind === 'user')?.turnId,
    declined: declinedTurns(blocks),
    row: { actionsFor, now, locale, onError },
  };
  return (
    <ol className="transcript" ref={list}>
      <Rows rows={fold ? foldActivity(blocks, live) : blocks} drawing={drawing} top />
    </ol>
  );
}

/**
 * What arrived live in the conversation shown, kept between renders (see nextArrivals). Updating the ref in render is
 * safe: the same blocks give the same Arrivals, so a render that runs twice changes nothing.
 */
function useArrived(session: string, caughtUp: boolean, blocks: readonly Block[]): Arrivals {
  const seen = useRef<Arrivals | undefined>(undefined);
  seen.current = nextArrivals(seen.current, { session, caughtUp, ids: blocks.map((b) => b.id) }, Date.now());
  return seen.current;
}

/**
 * The cuts of a streaming answer, for Markdown (see nextCuts). Before each render it reads the length of the text
 * drawn at the last commit, `ref.current.textContent`, and never writes to the DOM. `watch` is the live watch
 * (Drawing.watch), undefined when the page is not watching this answer; `fresh` says the text it mounts with arrived
 * live. Under reduced motion there are none.
 *
 * The drawn text is read only under a watch: every answer re-renders with each row the transcript draws, and a long
 * finished one would be walked for a length nothing uses.
 */
export function useArrivals(ref: RefObject<HTMLElement | null>, text: string, watch?: string, fresh = false): Cut[] {
  const reduced = useReducedMotion();
  const last = useRef<CutState | undefined>(undefined);
  const watching = reduced ? undefined : watch;
  const drawn = watching === undefined ? undefined : ref.current?.textContent?.length;
  last.current = nextCuts(last.current, { watch: watching, text, drawn, fresh }, Date.now());
  return last.current.cuts;
}

/**
 * The list items for a run of rows: each tool group, each activity line and each other block.
 *
 * A tool result that found places or a route has a map (see MapView). Where every step is a row, the map is drawn
 * under its tool row. Where a turn's steps fold into an activity line, the map is a row of its own after the line
 * and so directly above the answer: the line is closed, and a map hidden in it would never be seen. `maps` is false
 * for the steps inside an opened line, so those maps are not drawn a second time. Either way turnMaps chooses: a
 * map whose places are all on another map beside it is drawn once, on the one that has more.
 */
function Rows({
  rows,
  drawing,
  maps = true,
  top = false,
}: {
  rows: (Block | Activity)[];
  drawing: Drawing;
  maps?: boolean;
  /**
   * The transcript's own rows, not the steps inside an activity line: a finished turn with no answer row to carry its
   * stats gets them on a line after it, and a run of tool calls folds into one line (foldRun). Inside an activity
   * line, which has folded the turn already, neither.
   */
  top?: boolean;
}): ReactNode {
  const groups = groupRows(rows);
  const anchors = top ? lineAnchors(groups) : new Set<number>();
  // Every row is a fragment of the row and its line, so a turn that finishes adds the line without remounting the
  // row above it: a remount would replay its arrival and close what the owner had opened.
  return groups.map((g, i) => {
    const turnId = turnOf(g);
    // A turn that ended on a decline has no line of its own: the card's "Declined" is its last word. One that
    // answered before the decline still has its stats, in that answer's row.
    const own =
      anchors.has(i) && !drawing.statsAnswers.has(turnId) && !drawing.declined.has(turnId)
        ? finishedStats(drawing, turnId)
        : undefined;
    return (
      <Fragment key={rowKey(g)}>
        <RowItem g={g} drawing={drawing} maps={maps} runs={top} />
        {own && (
          <li className="row-turn-stats" data-kind="turn-stats">
            <TurnStatsLine view={own} />
          </li>
        )}
      </Fragment>
    );
  });
}

/** What a turn's stats show once it has finished; nothing while it runs, or for a turn the page has no stats for. */
function finishedStats(drawing: Drawing, turnId: string): StatsView | undefined {
  const stats = drawing.stats?.[turnId];
  if (!stats || !turnFinished(stats)) return undefined;
  return statsView(stats, drawing.turnModels?.[turnId], {
    first: turnId === drawing.firstTurn,
    models: rememberedModels()?.models,
  });
}

type Row = Block | ToolBlock[] | Activity;

const rowKey = (g: Row) => (Array.isArray(g) ? g[0].id : g.id);
const turnOf = (g: Row) => (Array.isArray(g) ? (g.at(-1)?.turnId ?? '') : g.turnId);

const isNotice = (g: Row) => !Array.isArray(g) && g.kind === 'notice';

/**
 * The rows a turn's own stats line goes after, for a turn with no answer row to carry them: each turn's last row that
 * is not a notice. The engine can send a notice
 * after the turn has ended (what it remembered, a conversation reopened from its save), and the reducer gives it the
 * finished turn's id; anchored on the last row, the line would jump under it and its fragment would remount, closing
 * a line the owner had opened. A turn of notices alone takes its last one.
 */
function lineAnchors(groups: readonly Row[]): Set<number> {
  const last = new Map<string, number>();
  groups.forEach((g, i) => {
    const turnId = turnOf(g);
    const held = last.get(turnId);
    if (held === undefined || !isNotice(g) || isNotice(groups[held])) last.set(turnId, i);
  });
  return new Set(last.values());
}

/**
 * A turn that ended done, so its numbers are final. As in the terminal, which draws its line only after a turn that
 * finished, a running, interrupted or failed turn has none.
 */
export const turnFinished = (t: TurnStats) => t.outcome === 'done';

/** Stats parts joined by the terminal's dots, the cache share coloured by how good it is. */
function StatsParts({ parts }: { parts: readonly StatsPart[] }): ReactNode {
  return parts.map((p, i) => (
    <Fragment key={p.kind}>
      {i > 0 && ' · '}
      <span className={p.tone ? `turn-stats-cache turn-stats-${p.tone}` : undefined}>{p.text}</span>
    </Fragment>
  ));
}

/**
 * A finished turn's stats as a disclosure, in two parts the caller places: the toggle, a chevron then the glance
 * (model, speed, cache), which goes in the answer's row; and the details it opens, the whole turn line and a row per
 * model request, which go under the row. The toggle is a button the keyboard reaches; the stylesheet hides it until
 * the answer is pointed at or holds the focus, where the pointer can hover. Nothing for a turn with no stats.
 */
function useStatsDisclosure(view: StatsView | undefined): { toggle?: ReactNode; details?: ReactNode } {
  const [open, setOpen] = useState(false);
  const id = useId();
  if (!view) return {};
  return {
    toggle: (
      <button
        type="button"
        className="turn-stats-toggle"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((was) => !was)}
      >
        <ChevronRight className="turn-stats-chevron" aria-hidden />
        <span className="turn-stats-glance">
          <span className="sr-only">Turn stats: </span>
          <StatsParts parts={view.glance} />
        </span>
      </button>
    ),
    details: (
      <div className="turn-stats-details" id={id} hidden={!open}>
        <p className="turn-stats-line">
          <StatsParts parts={view.line} />
        </p>
        <ol className="turn-stats-requests">
          {view.requests.map((row) => (
            <li key={row} className="turn-stats-request">
              {row}
            </li>
          ))}
        </ol>
      </div>
    ),
  };
}

/** The stats of a finished turn that has no answer row to carry them, on a line of their own after the turn. */
function TurnStatsLine({ view }: { view: StatsView }): ReactNode {
  const { toggle, details } = useStatsDisclosure(view);
  return (
    <>
      {toggle}
      {details}
    </>
  );
}

/**
 * One row of the transcript: a tool group, an activity line (with the maps it found) or another block. A tool group
 * with `runs` folds a long run into one line (foldRun); the maps of the calls it folds are drawn after that line, since
 * a map is part of the answer and the line is closed.
 */
function RowItem({ g, drawing, maps, runs }: { g: Row; drawing: Drawing; maps: boolean; runs: boolean }): ReactNode {
  if (Array.isArray(g)) {
    const shown = new Map(maps ? turnMaps(g).map(({ id, map }) => [id, map]) : []);
    const mapsOf = (calls: ToolBlock[]) =>
      calls.flatMap((b) => {
        const map = shown.get(b.id);
        return map ? [<MapView key={`map-${b.id}`} map={map} locale={drawing.row.locale} />] : [];
      });
    const pieces = runs ? foldRun(g) : g.map((call) => ({ kind: 'call' as const, call }));
    return (
      <li className="tools">
        {pieces.map((p) =>
          p.kind === 'calls' ? (
            <Fragment key={`run-${p.calls[0].id}`}>
              <ToolRun calls={p.calls} drawing={drawing} />
              {mapsOf(p.calls)}
            </Fragment>
          ) : (
            <Fragment key={p.call.id}>
              <ToolCall block={p.call} drawing={drawing} />
              {mapsOf([p.call])}
            </Fragment>
          ),
        )}
      </li>
    );
  }
  const row = (
    <li
      className={rowClass(g, drawing.arrived)}
      data-kind={g.kind}
      data-message={g.kind === 'user' || g.kind === 'assistant' ? g.id : undefined}
      data-marked={g.id === drawing.marked ? '' : undefined}
      data-editing={g.id === drawing.editing ? '' : undefined}
    >
      {g.kind === 'activity' ? (
        <ActivityLine activity={g} drawing={drawing} />
      ) : (
        <BlockView
          block={g}
          onAnswer={drawing.onAnswer}
          folder={drawing.folder}
          focused={g.id === drawing.waiting}
          row={drawing.row}
          aside={drawing.asides.has(g.id)}
          stats={drawing.statsAnswers.get(g.turnId) === g.id ? finishedStats(drawing, g.turnId) : undefined}
          sent={drawing.sentImages?.get(g.id)}
          watch={drawing.watch}
          arrived={drawing.arrived.has(g.id)}
        />
      )}
    </li>
  );
  if (g.kind !== 'activity') return row;
  return (
    <>
      {row}
      {turnMaps(g.steps).map(({ id, map }) => (
        <li key={`map-${id}`} className="row-map" data-kind="map">
          <MapView map={map} locale={drawing.row.locale} />
        </li>
      ))}
    </>
  );
}

/**
 * How a row moves into place when it arrived live: the owner's message rises from the composer, an approval rises
 * like a card, and an activity line (a chat turn's steps) drops in like a step. An activity line arrives with its
 * first step. Every other row, and every row that did not arrive live, just appears.
 */
const ARRIVES: Partial<Record<Block['kind'] | 'activity', string>> = {
  user: 'rise-message',
  approval: 'rise-card',
  activity: 'step-in',
};

function rowClass(g: Block | Activity, arrived: Arrivals['arrived']): string {
  const base = `row row-${g.kind}`;
  const move = ARRIVES[g.kind];
  const id = g.kind === 'activity' ? g.steps[0]?.id : g.id;
  return move && id !== undefined && arrived.has(id) ? `${base} ${move}` : base;
}

/** groupBlocks for rows that may hold activity lines: each line stands alone, and the blocks between are grouped. */
function groupRows(rows: (Block | Activity)[]): (Block | ToolBlock[] | Activity)[] {
  const out: (Block | ToolBlock[] | Activity)[] = [];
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

/**
 * A running activity line's words, as a live thought draws its own: the twinkling star, then the step at work with
 * a bright band sweeping across it. Split out so only a running line listens to the page clock.
 */
function LiveActivity({ text }: { text: string }): ReactNode {
  const frame = useFrame(FRAME_MS);
  return (
    <>
      <Twinkle frame={frame} />
      <span className="activity-text">
        <Shimmer text={text} frame={frame} />
      </span>
    </>
  );
}

/** A done line's words: what the steps did, then what failed (as an error), then what the owner declined or stopped. */
function ActivitySummary({ steps }: { steps: Activity['steps'] }): ReactNode {
  const { text, failed, unrun } = activitySummary(steps);
  return (
    <span className="activity-text">
      {text}
      {text && failed ? ', ' : ''}
      {failed && <span className="activity-trouble">{failed}</span>}
      {(text || failed) && unrun ? ', ' : ''}
      {unrun}
    </span>
  );
}

/**
 * One turn's steps as a single line (chat and ask). While the turn runs it names the step at work; while an approval
 * waits it stands still and says so, since then it is the owner who is deciding; once the answer arrives it is a
 * summary of what was done, with anything that failed in the error colour. It is a disclosure like a tool row,
 * closed until the owner opens it, and opened it shows the steps as the transcript draws them unfolded (a lone
 * thought as its text).
 */
function ActivityLine({ activity, drawing }: { activity: Activity; drawing: Drawing }): ReactNode {
  const phase = activityPhase(activity, drawing.live);
  const title =
    phase === 'running' ? (
      <LiveActivity text={currentStep(activity.steps)} />
    ) : phase === 'waiting' ? (
      <span className="activity-text">Waiting for your answer</span>
    ) : (
      <ActivitySummary steps={activity.steps} />
    );
  // A turn that only thought opens straight to the thought: a "Thought" row inside would be a second thing to open.
  const only = activity.steps.length === 1 ? activity.steps[0] : undefined;
  return (
    <Collapsible
      className={`activity activity-${phase}`}
      chevronPosition="start"
      defaultIsOpen={false}
      trigger={<span className="activity-title">{title}</span>}
    >
      {only?.kind === 'thinking' ? (
        <p className="thinking-text">{only.text}</p>
      ) : (
        <ol className="activity-steps">
          <Rows rows={activity.steps} drawing={drawing} maps={false} />
        </ol>
      )}
    </Collapsible>
  );
}

/**
 * Whether an answer has its row yet: only once it has finished and has words, so a half-written one is never
 * copied or shared.
 */
export function hasActions(block: { streaming: boolean; text: string }): boolean {
  return !block.streaming && block.text.trim() !== '';
}

/**
 * Whether a click on a message offers its Copy button. A click that ends a drag across the text leaves a selection,
 * and the second click of a double click selects a word: neither offers, so selecting text works as it always did. A
 * click on a link, a button or another control is that control's own.
 */
export function clickOffersCopy(click: { clicks: number; selecting: boolean; onControl: boolean }): boolean {
  return click.clicks === 1 && !click.selecting && !click.onControl;
}

/** What a click may land on inside a message that already does something of its own. */
const CONTROLS = 'a, button, input, textarea, select, summary, [role="button"], [role="menuitem"], [contenteditable]';

/**
 * Which message is marked after a click. A click on a message marks it; a click anywhere else marks none. A click
 * that does not offer Copy (it ended a selection, or landed on a control such as the Copy button itself) leaves the
 * mark where it was, so the owner can select text or press the button he was just shown.
 */
export function markAfterClick(
  marked: string | undefined,
  click: { message: string | undefined; clicks: number; selecting: boolean; onControl: boolean },
): string | undefined {
  if (click.message === undefined && !click.onControl) return undefined;
  return click.message !== undefined && clickOffersCopy(click) ? click.message : marked;
}

/**
 * Makes a click or tap on a message offer Copy: the message is marked, and the stylesheet lights the Copy button of a
 * marked message. Focus stays where it was: a button that took focus could be off screen, and Space would then copy
 * when the owner meant to scroll. A click elsewhere or Escape clears the mark. The listeners are on the document, so
 * one pair serves every message and "elsewhere" includes the rest of the page. Returns the undo.
 */
function markOnClick(list: HTMLElement, setMarked: (next: (marked: string | undefined) => string | undefined) => void) {
  const onClick = (event: MouseEvent) => {
    const target = event.target instanceof Element ? event.target : undefined;
    const row = target && list.contains(target) ? target.closest<HTMLElement>('[data-message]') : null;
    const click = {
      message: row?.dataset.message,
      clicks: event.detail,
      selecting: !(document.getSelection()?.isCollapsed ?? true),
      onControl: target?.closest(CONTROLS) != null,
    };
    setMarked((marked) => markAfterClick(marked, click));
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.key === 'Escape') setMarked(() => undefined);
  };
  document.addEventListener('click', onClick);
  document.addEventListener('keydown', onKey);
  return () => {
    document.removeEventListener('click', onClick);
    document.removeEventListener('keydown', onKey);
  };
}

const STEP_WORDS = { done: 'Done', in_progress: 'In progress', pending: 'To do' } as const;

/**
 * A plan step's mark, the terminal's (src/ui/turn.tsx PlanView): a tick for done, an arrow for the step at work and a
 * circle for the rest. The shapes tell the states apart without their colours, and nothing pulses, so the step at
 * work still shows under Reduce Motion. They are drawn for the eye; a screen reader hears STEP_WORDS.
 */
const STEP_MARK = { done: '✓', in_progress: '▸', pending: '○' } as const;

/**
 * A streaming thought's title, as the terminal draws it: the twinkling star in the row's mark slot and "Thinking…"
 * with a bright band sweeping across it. Split out so only a live thought listens to the page clock.
 */
function LiveThinking(): ReactNode {
  const frame = useFrame(FRAME_MS);
  return (
    <>
      <span className="mark-slot" aria-hidden="true">
        <Twinkle frame={frame} />
      </span>
      <Shimmer text="Thinking…" frame={frame} />
    </>
  );
}

/**
 * A finished thought's title: how long it took ("Thought for 4 s"), or plain "Thought" when its frames carried no
 * times, after an empty mark slot, so its words stay where the live ones were.
 */
function ThoughtTitle({ ms }: { ms?: number }): ReactNode {
  return (
    <>
      <span className="mark-slot" aria-hidden="true" />
      {thoughtWords(ms) ?? 'Thought'}
    </>
  );
}

/**
 * The row under one message: Copy, what the conversation adds for it, the turn's stats under its answer, and its
 * time; the stats' details open under the row. An aside before a tool call gets Copy alone, so each step of a turn
 * does not grow a full row; the turn's answer keeps everything.
 */
function MessageRowView({
  block,
  row,
  aside,
  stats,
}: {
  block: MessageBlock;
  row: MessageRow;
  aside: boolean;
  stats?: StatsView;
}): ReactNode {
  const { toggle, details } = useStatsDisclosure(aside ? undefined : stats);
  return (
    <>
      <MessageActions
        side={block.kind}
        copy={block.text}
        actions={aside ? undefined : row.actionsFor?.(block)}
        at={aside ? undefined : block.at}
        stats={toggle}
        now={row.now}
        locale={row.locale}
        onError={row.onError}
      />
      {details}
    </>
  );
}

function BlockView({
  block,
  onAnswer,
  folder,
  focused,
  row,
  aside,
  stats,
  sent,
  watch,
  arrived,
}: {
  block: Block;
  onAnswer: SendAnswer;
  folder?: string;
  focused: boolean;
  row: MessageRow;
  /** The block is an aside before a tool call (see asideIds). */
  aside: boolean;
  /** The turn's stats, for the answer whose row carries them. */
  stats?: StatsView;
  /** The images sent with this message, when this page sent it. */
  sent?: string[];
  /** The live watch, which a streaming answer's words fade in under. */
  watch?: string;
  /** The block arrived while the page watched live, so the words an answer mounts with are new too. */
  arrived?: boolean;
}): ReactNode {
  switch (block.kind) {
    case 'user':
      return (
        <>
          <ChatMessage sender="user">
            <ChatMessageBubble className="user-bubble">{block.text}</ChatMessageBubble>
          </ChatMessage>
          <SentImages images={sent} />
          <MessageRowView block={block} row={row} aside={aside} />
        </>
      );
    case 'assistant':
      return (
        <>
          <ChatMessage sender="assistant">
            <AnswerText text={block.text} streaming={block.streaming} watch={watch} fresh={arrived} />
          </ChatMessage>
          {hasActions(block) && <MessageRowView block={block} row={row} aside={aside} stats={stats} />}
        </>
      );
    case 'thinking':
      // Keyed on streaming so the row opens while it streams and folds once, when the thought is done.
      return (
        <Collapsible
          key={String(block.streaming)}
          className="thinking"
          chevronPosition="start"
          defaultIsOpen={block.streaming}
          trigger={
            <span className="thinking-title">
              {block.streaming ? <LiveThinking /> : <ThoughtTitle ms={block.ms} />}
            </span>
          }
        >
          <p className="thinking-text">{block.text}</p>
        </Collapsible>
      );
    case 'plan':
      // Each step is on the tool rows' grid: an empty chevron slot, its mark, then its words.
      return (
        <ul className="plan" aria-label="Plan">
          {block.steps.map((step, i) => (
            <li key={i} className={`mark-line step step-${step.status}`}>
              <span className="chevron-slot" aria-hidden="true" />
              <span className="mark-slot" aria-hidden="true">
                {STEP_MARK[step.status]}
              </span>
              <span className="mark-line-text">
                <span className="sr-only">{STEP_WORDS[step.status]}: </span>
                {step.text}
              </span>
            </li>
          ))}
        </ul>
      );
    case 'notice':
      return <SystemLine tone={block.tone ?? 'warn'}>{block.text}</SystemLine>;
    case 'compaction':
      return <SystemLine tone="info">{compactionLine(block.state, block.before)}</SystemLine>;
    case 'escalation':
      return <SystemLine tone="warn">{`Switched from ${block.from} to ${block.to}: ${block.reason}.`}</SystemLine>;
    case 'approval':
      return <ApprovalCard block={block} onAnswer={onAnswer} autoFocus={focused} folder={folder} />;
    case 'tool':
      return <ToolLine block={block} />;
  }
}

/**
 * How a system line reads, with the terminal's mark and colour for each (src/ui/components.tsx Notice), as the
 * terminal draws the same events (src/ui/turn.tsx): a warning, which a notice is unless the engine marks it as
 * information and a switch of model always is, or information, which a routine notice and a compaction are.
 */
type LineTone = 'warn' | 'info';

const LINE_MARK: Record<LineTone, string> = { warn: '▲', info: '·' };

/**
 * A line quail adds to the conversation (a notice, a compaction, a switch of model), drawn as a row on the tool rows'
 * grid: its tone's mark in the mark slot, then its words in the tone's colour. Centred grey paragraphs all looked
 * alike, so a reply that hit the token limit read like a routine note; the mark and colour tell them apart.
 */
function SystemLine({ tone, children }: { tone: LineTone; children: string }): ReactNode {
  return (
    <p className={`mark-line system-line-${tone}`}>
      <span className="chevron-slot" aria-hidden="true" />
      <span className="mark-slot" aria-hidden="true">
        {LINE_MARK[tone]}
      </span>
      <span className="mark-line-text">{children}</span>
    </p>
  );
}

/**
 * quail's words. Only an answer that streams while the page watches live passes cuts, so its words fade in as they
 * arrive; a finished one renders as it always did. `fresh` says the answer itself arrived live, so the words it first
 * shows with are new as well.
 */
function AnswerText(o: { text: string; streaming: boolean; watch?: string; fresh?: boolean }): ReactNode {
  const { text, streaming } = o;
  const ref = useRef<HTMLDivElement>(null);
  const cuts = useArrivals(ref, text, streaming ? o.watch : undefined, o.fresh);
  return (
    <div ref={ref} className={streaming ? 'assistant streaming' : 'assistant'}>
      <Markdown text={text} cuts={streaming ? cuts : undefined} />
    </div>
  );
}

/** A tool call's row, with the newest call's full output and the drop-in of one that arrived live. */
function ToolCall({ block, drawing }: { block: ToolBlock; drawing: Drawing }): ReactNode {
  return (
    <ToolLine
      block={block}
      output={block.id === drawing.lastToolId ? drawing.lastOutput : undefined}
      arrived={drawing.arrived.has(block.id)}
    />
  );
}

/**
 * How long a tool call or a run of them took: milliseconds under a second, then as every time on the page is written,
 * with a space before the unit ("23 ms", "4.2 s", "1 min 15 s").
 */
const toolTime = (ms: number | undefined): string =>
  ms === undefined ? '' : ms < 1000 ? `${ms} ms` : duration(ms / 1000, 'spaced');

/**
 * A run of tool calls folded into one line (code and work; see foldRun): what they did ("Searched once, read 1 file,
 * ran 1 command") on the rows' grid after an empty mark slot, and their time together at the far edge. It is a
 * disclosure like a tool row, closed until the owner opens it, and opened it shows the calls' rows.
 */
function ToolRun({ calls, drawing }: { calls: ToolBlock[]; drawing: Drawing }): ReactNode {
  const timed = calls.filter((c) => c.ms !== undefined);
  const time = timed.length ? toolTime(timed.reduce((sum, c) => sum + (c.ms ?? 0), 0)) : '';
  return (
    <div className="tool" data-kind="tool-run">
      <Collapsible
        chevronPosition="start"
        defaultIsOpen={false}
        trigger={
          <span className="tool-row">
            <span className="mark-slot" aria-hidden="true" />
            <span className="tool-cell tool-run-words">{deedsSentence(calls)}</span>
            {time && <span className="tool-cell tool-time">{time}</span>}
          </span>
        }
      >
        <div className="tool-run-calls">
          {calls.map((b) => (
            <ToolCall key={b.id} block={b} drawing={drawing} />
          ))}
        </div>
      </Collapsible>
    </div>
  );
}

/** Longest label and detail a row shows whole on a desktop; past these the line is cut and the panel has the rest. */
export const LABEL_FITS = 48;
export const DETAIL_FITS = 40;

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
 * How a finished call that did not simply succeed is marked, as the terminal marks it (src/ui/components.tsx): a
 * triangle for one that did its job but left a failed check (an edit that left compiler errors), a cross for one that
 * failed. They differ from a success's square by shape, not only by colour; the stylesheet colours them by the row.
 */
const TROUBLE_MARK = {
  warning: { glyph: '▲', word: 'Check failed' },
  error: { glyph: '✗', word: 'Failed' },
} as const;

/**
 * The status mark of a tool row, each with its word for a screen reader: while it runs, the terminal's braille
 * spinner in the muted text colour; after, the success square, or a warning's or a failure's mark (TROUBLE_MARK).
 */
function ToolStatus({ state, frame }: { state: ToolBlock['state']; frame: number }): ReactNode {
  if (state === 'warning' || state === 'error') {
    const { glyph, word } = TROUBLE_MARK[state];
    return (
      <span className="mark-slot">
        <span aria-hidden="true">{glyph}</span>
        <span className="sr-only">{word}</span>
      </span>
    );
  }
  const mark =
    state === 'running' ? <FlowSpinner frame={frame} label="Running" /> : <StatusDot variant="success" label="Done" />;
  return <span className="mark-slot">{mark}</span>;
}

/**
 * One tool call. A row with something more to show is a Collapsible whose trigger holds the cells; one without is
 * a plain row with the same cells and an empty slot the width of the chevron, so both line up. It leads with a plain
 * verb (toolRowVerb), and the tool's own name is the row's tooltip and heads what it opens to. A tooltip reaches
 * neither the keyboard nor touch, and a plain row takes no focus, so the name is also said after the verb for a
 * screen reader. While it runs, its verb shimmers as the terminal's name does; only a running row listens to the
 * page clock.
 */
function ToolLine({ block, output, arrived }: { block: ToolBlock; output?: LastOutput; arrived?: boolean }): ReactNode {
  const running = block.state === 'running';
  const className = `tool tool-${block.state}${arrived ? ' step-in' : ''}`;
  const frame = useFrame(FRAME_MS, running);
  const time = toolTime(block.ms);
  const detail = running ? (block.progress ?? 'running') : block.summary;
  const more = toolHasMore(block, detail, output);
  const verb = toolRowVerb(block.name, callPhase(block));
  const cells = (
    <>
      <ToolStatus state={block.state} frame={frame} />
      <span className="tool-cell tool-verb">
        {running ? <Shimmer text={verb} frame={frame} /> : verb}
        {verbHidesName(block.name) && <span className="sr-only"> ({block.name})</span>}
      </span>
      {block.label && <span className="tool-cell tool-label">{block.label}</span>}
      <span className="tool-cell tool-detail">{detail}</span>
      {time && <span className="tool-cell tool-time">{time}</span>}
    </>
  );
  if (!more) {
    return (
      <div className={className} data-kind="tool">
        <div className="tool-row" title={block.name}>
          <span className="chevron-slot" aria-hidden="true" />
          {cells}
        </div>
      </div>
    );
  }
  return (
    <div className={className} data-kind="tool">
      <Collapsible
        chevronPosition="start"
        defaultIsOpen={false}
        trigger={
          <span className="tool-row" title={block.name}>
            {cells}
          </span>
        }
      >
        <pre className="tool-more">{toolMore(block, detail, output)}</pre>
      </Collapsible>
    </div>
  );
}
