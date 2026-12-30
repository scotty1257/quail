import { Card } from '@astryxdesign/core/Card';
import { ChatMessage, ChatMessageBubble } from '@astryxdesign/core/Chat';
import { Collapsible } from '@astryxdesign/core/Collapsible';
import { isImeKeyEvent } from '@astryxdesign/core/utils';
import {
  type CSSProperties,
  Fragment,
  memo,
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react';
import type { Block } from '../../../src/interaction/blocks';
import { callLabel, showsWhole } from '../../../src/interaction/calllabel';
import type { MergedCard } from '../../../src/interaction/card';
import type { Source } from '../../../src/interaction/citations';
import { codeSpans } from '../../../src/interaction/codespans';
import type { FinanceDisplay } from '../../../src/interaction/finance';
import type { Reading } from '../../../src/interaction/reading';
import type { TurnStatsState } from '../../../src/interaction/turnstats';
import { withoutReversal } from '../../../src/util/text';
import type { Draft, TurnEffect, TurnFinance, TurnImage, TurnMap, TurnWeather } from '../activity';
import { type Arrivals, type Cut, type CutState, nextArrivals, nextCuts } from '../arrive';
import { changedFile } from '../cards';
import { inFolder, showDiffFile } from '../diffpane';
import { layerOpen } from '../escape';
import { type AppIcon, Brain, ClockRotateRight, EditPencil, Page, Search, Terminal } from '../icons';
import { CallLabel, InOrder, tooltipInOrder } from '../inorder';
import { keepSame, sameFields } from '../keep';
import { Markdown } from '../markdown';
import { rememberedModels } from '../modelpicker';
import { useReducedMotion } from '../pixel/frame';
import { type Receipts, receiptLine } from '../receipts';
import { drawOnce, itemsAtRest, maySkip } from '../resting';
import {
  type ActivityRow,
  type AnswerRow,
  type DetailCard,
  type LastOutput,
  type LineTone,
  type NoticeTopic,
  type PlanRow,
  type SystemRow,
  type ThinkingRow,
  type ToolCallRow,
  type ToolPiece,
  type ToolsRow,
  type TranscriptPart,
  type TranscriptRow,
  type TurnChanges,
  transcriptParts,
  transcriptRows,
  type UserRow,
  withoutDocked,
} from '../rows';
import type { StepKind } from '../steps';
import type { TickTodo } from '../ticks';
import { messageTime, timeZone } from '../time';
import type { ReadToolImage } from '../toolimages';
import {
  type Metric,
  type PillPart,
  type Placed,
  placeRow,
  type Segment,
  type StatsView,
  type Timeline,
} from '../turnfoot';
import { AnsweredCard } from './AnsweredCard';
import { ApprovalCard, type SendAnswer } from './ApprovalCard';
import type { FileOpener } from './CardFrame';
import { CardView } from './CardView';
import { CompanyView } from './CompanyView';
import { DrawingsHeard, DrawingView, type PicturesHere } from './Drawing';
import { LiveDots } from './LiveDots';
import { MapView } from './MapView';
import { type MessageAction, MessageActions } from './MessageActions';
import { QuoteView } from './QuoteView';
import { ReadingBar } from './ReadingBar';
import { SavedImages, SentImages } from './SentImages';
import { ToolImages } from './ToolImages';
import { WeatherView } from './WeatherView';

/** A message: the owner's own words, or one of quail's replies. */
export type MessageBlock = Extract<Block, { kind: 'user' | 'assistant' }>;

export type { Answer } from './ApprovalCard';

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

/**
 * What the page adds to the rows (see transcriptRows): what the owner does here and what arrived while he watched,
 * by row id, and what an element needs to act.
 */
interface Drawing {
  onAnswer: SendAnswer;
  /** The conversation's working folder, which an approval card names. */
  folder?: string;
  /** The message the owner last clicked, whose Copy button is lit. */
  marked?: string;
  /** The owner's message being edited in the composer, whose bubble is ringed. */
  editing?: string;
  /** The blocks that arrived while the page watched live: their rows move into place (see nextArrivals). */
  arrived: Arrivals['arrived'];
  /** Names the live watch while the page has one, so a streaming answer's words fade in (see useArrivals). */
  watch?: string;
  /** Fetches a tool's saved image (image.read); without it the thumbnails stay placeholders. */
  readImage?: ReadToolImage;
  /** Ticks a todo on its list card (todos.set); without it the boxes are only drawn. */
  onTick?: TickTodo;
  /** Fetches an image sent with a replayed message, by its id. */
  readSent?: ReadToolImage;
  /** The pictures drawn on this Mac, in the app. */
  pictures?: PicturesHere;
  /** The conversation shown, whose Changes pane a change chip opens. */
  session: string;
  /** What came of the acts the calls did for the owner, and their Undo (useReceipts); without it they have no line. */
  receipts?: Receipts;
  row: MessageRow;
  /** The owner's messages whose exchange divider shows their time: their own rows keep it for a screen reader only. */
  dated: ReadonlySet<string>;
  /**
   * The reader's day and time zone. A message's time names its day once that is over and is told in the zone the
   * reader is in, so a new day or zone draws every row again.
   */
  day: string;
}

/**
 * The conversation's transcript: the rows transcriptRows works out, grouped into the owner's messages and quail's
 * turns by transcriptParts, each drawn as its element. Nothing about which rows there are, in what order or in which
 * turn, is decided here.
 */
export function Transcript({
  blocks,
  onAnswer,
  folder,
  lastOutput,
  cardOutputs,
  mode = 'work',
  live = false,
  draft,
  reading,
  covered = false,
  marked: startsMarked,
  sentImages,
  readImage,
  onTick,
  readSent,
  pictures,
  editing,
  session = '',
  caughtUp = false,
  stats,
  turnModels,
  actionsFor,
  now,
  locale,
  onError,
  docked,
  tail,
  receipts,
}: {
  blocks: Block[];
  onAnswer: SendAnswer;
  /**
   * The busy line while quail works, or the hatch once a long task is done: drawn as the newest turn's last row, so
   * it sits on that turn's tint (see transcriptParts).
   */
  tail?: ReactNode;
  /**
   * The approvals docked on the composer instead, by block id (useApprovalDock): their rows are left out, and one that
   * moves here from the dock, answered, does not rise again (the dock raised it as it arrived).
   */
  docked?: ReadonlySet<string>;
  /** The conversation's working folder, which an approval card names; unknown, the cards name none. */
  folder?: string;
  lastOutput?: LastOutput;
  /** What the calls with a card in their row printed, by block id (ConversationState.cardOutputs). */
  cardOutputs?: Readonly<Record<string, string>>;
  /** The conversation's mode: chat, ask and code fold each turn's steps into one activity line (see foldsActivity). */
  mode?: string;
  /** A turn is running: the newest turn's activity line names the step at work. */
  live?: boolean;
  /** The tool call the model is writing now: the running line names it. */
  draft?: Draft;
  /** How far the model has read a long prompt: the running line says so, with a bar. */
  reading?: Reading;
  /** The message that starts out marked; a click sets it from then on (the tests pass one). */
  marked?: string;
  /** The images this page sent with a message, by the message's id; each is drawn as a button that opens it. */
  sentImages?: ReadonlyMap<string, string[]>;
  /** Fetches a tool's saved image by path (image.read); without it the thumbnails stay placeholders. */
  readImage?: ReadToolImage;
  /** Ticks a todo on its list card (todos.set); without it the boxes are only drawn. */
  onTick?: TickTodo;
  /** Fetches an image sent with a replayed message, by its id (image.read); likewise. */
  readSent?: ReadToolImage;
  /** The pictures drawn on this Mac, for a drawing /image asked for; without it the command's words stand there. */
  pictures?: PicturesHere;
  /** The owner's message being edited in the composer. */
  editing?: string;
  /** Something over the transcript is waiting for Escape (a question card, Compare): the Copy mark leaves it the key. */
  covered?: boolean;
  /** The conversation shown: what arrived live is told apart per conversation, whose block ids can be the same. */
  session?: string;
  /** The page has caught up with the conversation's replay (Conversations.caughtUp); until then nothing moves. */
  caughtUp?: boolean;
  /** How each turn performed (ConversationState.stats): a finished turn's answer gets its stats in its row. */
  stats?: TurnStatsState;
  /** The model each finished turn used, which leads its stats. */
  turnModels?: Readonly<Record<string, string>>;
  /** What came of the acts the calls did for the owner, and their Undo (useReceipts). */
  receipts?: Receipts;
} & MessageRow): ReactNode {
  const list = useRef<HTMLOListElement>(null);
  const [marked, setMarked] = useState(startsMarked);
  /** The mark Escape puts out: none while something over the transcript has the key. */
  const markForEscape = useRef(marked);
  markForEscape.current = covered ? undefined : marked;
  useEffect(() => (list.current ? markOnClick(list.current, markForEscape, setMarked) : undefined), []);
  const arrivals = useArrived(session, caughtUp, blocks);
  const fromDock = useOnceDocked(session, docked);
  const all = transcriptRows({
    blocks,
    mode,
    live,
    draft,
    reading,
    stats: stats?.turns,
    turnModels,
    models: rememberedModels()?.models,
    lastOutput,
    cardOutputs,
    sentImages,
  });
  const rows = withoutDocked(all, docked);
  const parts = useKept(transcriptParts(rows, { tail: Boolean(tail) }));
  const atRest = itemsAtRest(parts);
  const drawn = useKept(drawingsIn(blocks));
  useDrawnOnce(list);
  const drawing: Drawing = {
    onAnswer,
    folder,
    marked,
    editing,
    readImage,
    onTick,
    readSent,
    pictures,
    session,
    receipts,
    arrived: arrivedHere(arrivals.arrived, fromDock),
    watch: arrivals.caughtUp ? `${session}#${arrivals.watch}` : undefined,
    row: { actionsFor, now, locale, onError },
    dated: new Set(parts.flatMap((p) => (p.kind === 'message' && p.divider !== undefined ? [p.row.id] : []))),
    day: `${new Date(now ?? Date.now()).toDateString()} ${timeZone()}`,
  };
  return (
    <>
      <ol className="transcript" ref={list}>
        <Parts parts={parts} atRest={atRest} drawing={drawing} tail={tail} />
      </ol>
      {pictures && <DrawingsHeard key={session} store={pictures.store} ids={drawn} />}
    </>
  );
}

/** The drawings that /image asked for in a conversation, by their ids. */
const drawingsIn = (blocks: readonly Block[]): string[] =>
  blocks.flatMap((block) => (block.kind === 'output' && block.drawing !== undefined ? [block.drawing] : []));

/** Has each item at rest drawn once while the page is idle (drawOnce). */
function useDrawnOnce(list: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    if (!list.current || !maySkip()) return;
    const drawer = drawOnce(list.current);
    drawer.wake();
    return () => drawer.stop();
  }, [list]);
}

/**
 * The value, with whatever in it equals the last render's kept as that render had it (see keepSame), so RowItem can
 * tell which rows changed. Updating the ref in render is safe: a render that runs twice keeps the same value.
 */
function useKept<T>(value: T): T {
  const last = useRef<T>(undefined);
  last.current = keepSame(last.current, value);
  return last.current;
}

/**
 * What arrived live in the conversation shown, kept between renders (see nextArrivals). Updating the ref in render is
 * safe: the same blocks give the same Arrivals, so a render that runs twice changes nothing.
 */
function useArrived(session: string, caughtUp: boolean, blocks: readonly Block[]): Arrivals {
  const seen = useRef<Arrivals | undefined>(undefined);
  const now = {
    session,
    caughtUp,
    ids: blocks.map((b) => b.id),
    message: blocks.findLast((b) => b.kind === 'user')?.id,
  };
  seen.current = nextArrivals(seen.current, now, Date.now());
  return seen.current;
}

/**
 * The approvals this conversation has had in the dock (useApprovalDock), kept between renders, per conversation, whose
 * block ids can be the same as another's. Adding in render is safe: a render that runs twice adds the same ids.
 */
function useOnceDocked(session: string, docked: ReadonlySet<string> | undefined): ReadonlySet<string> {
  const seen = useRef<{ session: string; ids: Set<string> } | undefined>(undefined);
  if (seen.current?.session !== session) seen.current = { session, ids: new Set() };
  for (const id of docked ?? []) seen.current.ids.add(id);
  return seen.current.ids;
}

/**
 * What moves into place in the transcript: every arrival but the approvals that arrived in the dock. One rose there,
 * so when it moves here answered it just appears.
 */
function arrivedHere(arrived: Arrivals['arrived'], fromDock: ReadonlySet<string>): Arrivals['arrived'] {
  if (![...arrived.keys()].some((id) => fromDock.has(id))) return arrived;
  return new Map([...arrived].filter(([id]) => !fromDock.has(id)));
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
 * The transcript's own list items: each of the owner's messages, after its exchange's divider, and each of quail's
 * turns as one item holding its rows, which the stylesheet sets on a tint; the rows before the first message are the
 * transcript's own. Each is keyed by its message, so a part that arrives later remounts none before it. `tail` is
 * drawn where transcriptParts marks it, as the last row there.
 */
function Parts({
  parts,
  atRest,
  drawing,
  tail,
}: {
  parts: readonly TranscriptPart[];
  /** The items the browser may leave undrawn off screen (itemsAtRest). */
  atRest: ReadonlySet<string>;
  drawing: Drawing;
  tail: ReactNode;
}): ReactNode {
  return parts.map((part) => {
    if (part.kind === 'message') {
      return (
        <Fragment key={part.row.id}>
          {part.divider !== undefined && <ExchangeDivider at={part.divider} message={part.row.id} drawing={drawing} />}
          <RowItem row={part.row} drawing={drawing} rests={atRest.has(part.row.id)} />
        </Fragment>
      );
    }
    if (part.kind === 'opening') {
      return (
        <Fragment key="opening">
          <Rows rows={part.rows} drawing={drawing} />
          {part.tail && <li>{tail}</li>}
        </Fragment>
      );
    }
    return (
      <li key={part.id} className="turn-band" data-rests={atRest.has(part.id) ? '' : undefined}>
        <ol className="turn-rows">
          <Rows rows={part.rows} drawing={drawing} />
          {part.tail && <li className="turn-tail">{tail}</li>}
        </ol>
      </li>
    );
  });
}

/**
 * The divider's classes: it rises with its message when the message arrived live, so the two move as one, and
 * otherwise just appears (see ARRIVES).
 */
export function dividerClass(message: string, arrived: Arrivals['arrived']): string {
  return arrived.has(message) ? 'exchange-divider rise-message' : 'exchange-divider';
}

/**
 * The line before a later exchange: when its message was said, centred between two hairlines, as the message's own
 * time is written. It stands in for the time in the message's row, which is then out of sight (Drawing.dated). A
 * screen reader skips the divider and hears that time instead, right after the message: a list item that only said
 * the time would be one more stop, before the words it belongs to.
 */
function ExchangeDivider({ at, message, drawing }: { at: number; message: string; drawing: Drawing }): ReactNode {
  const time = messageTime(at, drawing.row.now ?? Date.now(), drawing.row.locale);
  if (!time) return null;
  return (
    <li className={dividerClass(message, drawing.arrived)} aria-hidden="true">
      <time dateTime={time.iso} title={time.full}>
        {time.text}
      </time>
    </li>
  );
}

/** The list items for some rows, each keyed by its row so a row that arrives later remounts none before it. */
function Rows({ rows, drawing }: { rows: readonly TranscriptRow[]; drawing: Drawing }): ReactNode {
  return rows.map((row) => <RowItem key={row.id} row={row} drawing={drawing} />);
}

interface RowProps {
  row: TranscriptRow;
  drawing: Drawing;
  /** A message at rest (itemsAtRest), which the stylesheet leaves undrawn off screen. */
  rests?: boolean;
}

/** Every block a row draws, by id: its own, and those of the steps folded into it. */
function drawnIds(row: TranscriptRow): string[] {
  if (row.kind === 'activity') return [row.id, row.firstStep, ...row.steps.flatMap(drawnIds)];
  if (row.kind === 'weather' || row.kind === 'finance' || row.kind === 'card' || row.kind === 'effect')
    return [row.id, row.toolId];
  if (row.kind !== 'tools') return [row.id];
  return row.pieces.flatMap((p) =>
    p.kind === 'call' ? [p.call.id] : p.steps.map((s) => (s.kind === 'call' ? s.call.id : s.answer.id)),
  );
}

/**
 * Whether a row would draw as it did, so it need not be drawn again. It is the same row (useKept) and is drawn with the
 * same things, where what names single messages (the marked one, what just arrived) counts only for the blocks this
 * row draws. While an answer streams at 60 tokens a second this leaves its own row to draw; without it every delta
 * drew them all, and a dozen exchanges with code kept the page busy the whole time.
 */
function sameRow(a: RowProps, b: RowProps): boolean {
  if (a.row !== b.row || a.rests !== b.rests) return false;
  const { marked: markedA, editing: editingA, arrived: arrivedA, dated: datedA, row: withA, ...restA } = a.drawing;
  const { marked: markedB, editing: editingB, arrived: arrivedB, dated: datedB, row: withB, ...restB } = b.drawing;
  if (!sameFields(restA, restB) || !sameFields(withA, withB)) return false;
  return drawnIds(a.row).every(
    (id) =>
      (id === markedA) === (id === markedB) &&
      (id === editingA) === (id === editingB) &&
      arrivedA.has(id) === arrivedB.has(id) &&
      datedA.has(id) === datedB.has(id),
  );
}

/** The list item for one row. */
const RowItem = memo(function RowItem({ row, drawing, rests = false }: RowProps): ReactNode {
  switch (row.kind) {
    case 'tools':
      return <ToolGroup row={row} drawing={drawing} />;
    case 'map':
      return (
        <li className="row-map" data-kind="map">
          <MapView map={row.map} locale={drawing.row.locale} />
        </li>
      );
    case 'weather':
      return (
        <li className={drawing.arrived.has(row.toolId) ? 'row-weather rise-card' : 'row-weather'} data-kind="weather">
          <WeatherView weather={row.weather} now={drawing.row.now} locale={drawing.row.locale} />
        </li>
      );
    case 'finance':
      return (
        <li className={drawing.arrived.has(row.toolId) ? 'row-finance rise-card' : 'row-finance'} data-kind="finance">
          <FinanceView finance={row.finance} drawing={drawing} />
        </li>
      );
    case 'card':
      return (
        <li className={drawing.arrived.has(row.toolId) ? 'row-card rise-card' : 'row-card'} data-kind="card">
          <AnswerCard card={row.card} drawing={drawing} />
        </li>
      );
    case 'effect':
      return (
        <li className="row-effect" data-kind="effect">
          <EffectLine effect={row.effect} receipts={drawing.receipts} />
        </li>
      );
    case 'images':
      return (
        <li className="row-images" data-kind="images">
          <ToolImages images={row.images} read={drawing.readImage} />
        </li>
      );
    case 'turn-stats':
      return (
        <li className="row-turn-stats" data-kind="turn-stats">
          <TurnStatsLine view={row.stats} />
        </li>
      );
    default: {
      const message = row.kind === 'user' || row.kind === 'assistant';
      return (
        <li
          className={rowClass(row, drawing.arrived)}
          data-kind={row.kind}
          data-message={message ? row.id : undefined}
          data-marked={row.id === drawing.marked ? '' : undefined}
          data-editing={row.id === drawing.editing ? '' : undefined}
          data-rests={rests ? '' : undefined}
        >
          <RowBody row={row} drawing={drawing} />
        </li>
      );
    }
  }
}, sameRow);

/** What a row of a block draws inside its list item. */
function RowBody({
  row,
  drawing,
}: {
  row: Exclude<
    TranscriptRow,
    { kind: 'tools' | 'map' | 'weather' | 'finance' | 'card' | 'images' | 'effect' | 'turn-stats' }
  >;
  drawing: Drawing;
}): ReactNode {
  switch (row.kind) {
    case 'user':
      return <UserMessage row={row} drawing={drawing} />;
    case 'assistant':
      return <AnswerMessage row={row} drawing={drawing} />;
    case 'thinking':
      return <Thinking row={row} />;
    case 'plan':
      return <PlanList row={row} />;
    case 'notice':
    case 'compaction':
    case 'escalation':
      return <SystemLine row={row} />;
    case 'output': {
      const words = (
        <Card className="command-output">
          <Markdown text={row.markdown} />
        </Card>
      );
      const { pictures } = drawing;
      if (row.drawing === undefined || !pictures) return words;
      return <DrawingView job={row.drawing} pictures={pictures} fallback={words} onError={drawing.row.onError} />;
    }
    case 'approval':
      if (row.block.answer !== undefined) return <AnsweredCard block={row.block} folder={drawing.folder} />;
      return (
        <ApprovalCard block={row.block} onAnswer={drawing.onAnswer} autoFocus={row.focused} folder={drawing.folder} />
      );
    case 'activity':
      return <ActivityLine row={row} drawing={drawing} />;
  }
}

/**
 * How a row moves into place when it arrived live: the owner's message rises from the composer, an approval rises
 * like a card, and an activity line (a chat turn's steps) drops in like a step. An activity line arrives with its
 * first step. Every other row, and every row that did not arrive live, just appears.
 */
const ARRIVES: Partial<Record<TranscriptRow['kind'], string>> = {
  user: 'rise-message',
  approval: 'rise-card',
  activity: 'step-in',
};

/** A row's classes: its kind, and how it moves into place when it arrived live (ARRIVES). */
export function rowClass(row: TranscriptRow, arrived: Arrivals['arrived']): string {
  const base = `row row-${row.kind}`;
  const move = ARRIVES[row.kind];
  const id = row.kind === 'activity' ? row.firstStep : row.id;
  return move && arrived.has(id) ? `${base} ${move}` : base;
}

/** The map of a piece of a tool group, drawn after it: a map is part of the answer, and a folded run is closed. */
const pieceMap = (shown: TurnMap | undefined, drawing: Drawing) =>
  shown && <MapView key={`map-${shown.id}`} map={shown.map} locale={drawing.row.locale} />;

/** The weather cards of a piece of a tool group, drawn after its map: a forecast is part of the answer too. */
const pieceWeathers = (weathers: readonly TurnWeather[], drawing: Drawing) =>
  weathers.map(({ id, weather }) => (
    <WeatherView key={`weather-${id}`} weather={weather} now={drawing.row.now} locale={drawing.row.locale} />
  ));

/** A finance result's card: a company's, or the quotes'. */
function FinanceView({ finance, drawing }: { finance: FinanceDisplay; drawing: Drawing }): ReactNode {
  const { now, locale } = drawing.row;
  if (finance.kind === 'company') return <CompanyView company={finance} now={now} locale={locale} />;
  return <QuoteView quote={finance} now={now} locale={locale} />;
}

/** The finance cards of a piece of a tool group, drawn after its weather. */
const pieceFinances = (finances: readonly TurnFinance[], drawing: Drawing) =>
  finances.map(({ id, finance }) => <FinanceView key={`finance-${id}`} finance={finance} drawing={drawing} />);

/** A display card that is part of the answer: a table, a calculation, the pages read, a list or a clock. */
function AnswerCard({ card, drawing }: { card: MergedCard['card']; drawing: Drawing }): ReactNode {
  const { now, locale } = drawing.row;
  return <CardView card={card} slot={ANSWER_SLOT} now={now} locale={locale} onTick={drawing.onTick} />;
}

const ANSWER_SLOT = { place: 'answer' } as const;

/** The display cards of a piece of a tool group, drawn after its finance cards. */
const pieceCards = (cards: readonly MergedCard[], drawing: Drawing) =>
  cards.map(({ id, card }) => <AnswerCard key={`card-${id}`} card={card} drawing={drawing} />);

/** The pictures of a piece of a tool group, drawn after it like its map. */
const pieceImages = (images: readonly TurnImage[], drawing: Drawing) =>
  images.map(({ id, images: shown }) => <ToolImages key={`images-${id}`} images={shown} read={drawing.readImage} />);

/** The acts of a piece of a tool group, a line each, drawn after its pictures. */
const pieceEffects = (effects: readonly TurnEffect[], drawing: Drawing) =>
  effects.map(({ id, effect }) => <EffectLine key={`effect-${id}`} effect={effect} receipts={drawing.receipts} />);

/**
 * What came of an act a call did for the owner, as its row says now, with Undo while it can be taken back: "✓ Added to
 * the calendar Home: Dentist, Thursday 31 December 2026, 14:00, 45 minutes.  Undo". What the engine answers the press
 * stands under it, and the line asks for the row again, so it says `Put back` once it is.
 */
function EffectLine({ effect, receipts }: { effect: number; receipts?: Receipts }): ReactNode {
  const view = receipts?.views.get(effect);
  const [told, setTold] = useState<string>();
  const [pressed, setPressed] = useState(false);
  if (!view || !receipts) return null;
  const line = receiptLine(view);
  const press = () => {
    setPressed(true);
    receipts.takeBack(effect).then((text) => {
      setTold(text);
      setPressed(false);
    });
  };
  return (
    <div className="effect-line" data-state={view.state}>
      <p className="effect-receipt">
        {line.mark && <span aria-hidden="true">{`${line.mark} `}</span>}
        <InOrder text={line.text} />
        {line.button && (
          <button type="button" className="effect-undo" disabled={pressed} onClick={press}>
            {line.button}
          </button>
        )}
      </p>
      {told && (
        <p className="effect-told" role="status">
          {told}
        </p>
      )}
    </div>
  );
}

/**
 * A run of tool calls, drawn as a timeline: each call's row, or a run folded into one line, each followed by the
 * turn's map when it found it, then, under a turn's last steps, the files the turn changed.
 */
function ToolGroup({ row, drawing }: { row: ToolsRow; drawing: Drawing }): ReactNode {
  return (
    <li className="tools">
      {row.pieces.map((p: ToolPiece) => (
        <Fragment key={p.kind === 'run' ? p.id : p.call.id}>
          {p.kind === 'run' ? <ToolRun piece={p} drawing={drawing} /> : <ToolCall call={p.call} drawing={drawing} />}
          {pieceMap(p.map, drawing)}
          {pieceWeathers(p.weathers, drawing)}
          {pieceFinances(p.finances, drawing)}
          {pieceCards(p.cards, drawing)}
          {pieceImages(p.images, drawing)}
          {pieceEffects(p.effects, drawing)}
        </Fragment>
      ))}
      {row.changes && <ChangeChips changes={row.changes} session={drawing.session} folder={drawing.folder} />}
    </li>
  );
}

/**
 * The files a turn changed, a chip each: its name, then the lines added and removed in the success and error colours.
 * The counts are each call's summed (see FileChange), so a line added and then removed counts in both where the pane
 * counts neither. A side with no lines is left out: "+4", not "+4 −0". Each is
 * a button that opens the conversation's Changes pane at the file (asked for by its path from the conversation's
 * `folder`, inFolder), named for a screen reader in words (see changeLabel) and with the whole path as its tooltip. A
 * file with no counts (a turn reopened from its save) has its name alone.
 */
function ChangeChips(props: { changes: TurnChanges; session: string; folder?: string }): ReactNode {
  const { changes, session, folder } = props;
  return (
    <ul className="tool-changes" aria-label="Files changed">
      {changes.files.map((file) => (
        <li key={file.path}>
          <button
            type="button"
            className="tool-change"
            title={tooltipInOrder(callLabel('edit_file', file.path))}
            aria-label={file.label}
            onClick={() => showDiffFile(session, inFolder(file.path, folder), changes.scope)}
          >
            <span className="tool-change-name">
              <InOrder text={file.name} />
            </span>
            {file.counts && (
              <>
                {file.counts.added > 0 && <span className="tool-change-added">+{file.counts.added}</span>}
                {file.counts.removed > 0 && <span className="tool-change-removed">−{file.counts.removed}</span>}
              </>
            )}
          </button>
        </li>
      ))}
    </ul>
  );
}

/**
 * The pill's words: the speed in the primary colour, the time, the cache share after a dot in its tone, the cost.
 * Inline text in one span, so the dots between parts keep their spaces.
 */
function PillParts({ parts }: { parts: readonly PillPart[] }): ReactNode {
  return (
    <span className="turn-stats-pill-text">
      {parts.map((p, i) => (
        <Fragment key={p.kind}>
          {i > 0 && ' · '}
          {p.tone && <span className={`turn-stats-dot turn-stats-${p.tone}`} aria-hidden />}
          <span className={p.kind === 'speed' ? 'turn-stats-speed' : undefined}>{p.text}</span>
        </Fragment>
      ))}
    </span>
  );
}

/** A request's stretches side by side, each as wide as its share of its time. Decoration: the legend says it. */
function SegmentBar({ segments, style }: { segments: readonly Segment[]; style?: CSSProperties }): ReactNode {
  return (
    <span className="turn-stats-bar" style={style} aria-hidden>
      {segments.map((g) => (
        <span key={g.kind} className={`turn-stats-seg turn-stats-seg-${g.kind}`} style={{ flexGrow: g.ms }} />
      ))}
    </span>
  );
}

/** A box placed on a waterfall track, in percent of its width. */
const placed = (p: Placed): CSSProperties => ({ left: `${p.left}%`, width: `${p.width}%` });

/**
 * A turn of several requests: a row each, its bar at its real place on the turn's clock, and the tool and approval
 * time before it drawn as a dashed box from the previous request's end. The label, the time and the cost are text; the
 * track is not.
 */
function Waterfall({ timeline }: { timeline: Timeline }): ReactNode {
  return (
    <ol className="turn-stats-waterfall">
      {timeline.rows.map((row) => {
        const { bar, gap } = placeRow(row, timeline.spanMs);
        return (
          <li key={row.label} className="turn-stats-request">
            <span className="turn-stats-request-label">{row.label}</span>
            <span className="turn-stats-track" aria-hidden>
              {gap && <span className="turn-stats-seg-gap" style={placed(gap)} />}
              <SegmentBar segments={row.segments} style={placed(bar)} />
            </span>
            <span className="turn-stats-request-time">{row.cost ? `${row.duration} · ${row.cost}` : row.duration}</span>
          </li>
        );
      })}
    </ol>
  );
}

/** A metric value's colour: the cache share's tone, or muted for a share with nothing to judge it by. */
const valueTone = (m: Metric): string =>
  m.tone ? `turn-stats-${m.tone}` : m.key === 'cache' ? 'turn-stats-muted' : '';

/**
 * The card a turn's pill opens, under the answer's row: where the time went (a bar for one request, a waterfall for
 * several), what else the turn paid for, the key to the colours, then the metric cells. Every number is text, so a
 * screen reader hears all of it.
 */
function StatsCard({ view, id, open }: { view: StatsView; id: string; open: boolean }): ReactNode {
  const { timeline } = view;
  return (
    <div className="turn-stats-card" id={id} hidden={!open}>
      <div className="turn-stats-head">
        <span className="turn-stats-title">{view.title}</span>
        {view.model && (
          <span className="turn-stats-model" title={view.model.id}>
            {view.model.id}
          </span>
        )}
      </div>
      {timeline.rows.length > 1 ? (
        <Waterfall timeline={timeline} />
      ) : (
        <SegmentBar segments={timeline.rows[0]?.segments ?? []} />
      )}
      {view.spent && <p className="turn-stats-spent">{view.spent}</p>}
      {view.legend.length > 0 && (
        <ul className="turn-stats-legend">
          {view.legend.map((l) => (
            <li key={l.kind}>
              <span className={`turn-stats-swatch turn-stats-seg-${l.kind}`} aria-hidden />
              {l.time ? `${l.label} ${l.time}` : l.label}
            </li>
          ))}
        </ul>
      )}
      <dl className="turn-stats-metrics">
        {view.metrics.map((m) => (
          <div key={m.key} className="turn-stats-metric">
            <dt>{m.label}</dt>
            <dd className={`turn-stats-value ${valueTone(m)}`.trim()}>{m.value}</dd>
            {m.sub && <dd className="turn-stats-sub">{m.sub}</dd>}
          </div>
        ))}
      </dl>
    </div>
  );
}

/**
 * A finished turn's stats as a disclosure, in two parts the caller places: the pill (speed, time, cache share), which
 * goes in the answer's row, and the card it opens, which goes under the row. The model's short name left the pill's
 * words for the card's full id; a screen reader still hears it first. The pill is a button the keyboard
 * reaches; the stylesheet hides it until the answer is pointed at or holds the focus, where the pointer can hover.
 * Nothing for a turn with no stats.
 */
function useStatsDisclosure(view: StatsView | undefined): { toggle?: ReactNode; details?: ReactNode } {
  const [open, setOpen] = useState(false);
  const id = useId();
  if (!view) return {};
  return {
    toggle: (
      <button
        type="button"
        className="turn-stats-pill"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((was) => !was)}
      >
        <span className="sr-only">{view.model ? `Turn stats for ${view.model.name}: ` : 'Turn stats: '}</span>
        <PillParts parts={view.pill} />
      </button>
    ),
    details: <StatsCard view={view} id={id} open={open} />,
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

/** A closed line's words: what the steps did, then what failed (as an error), then what the owner declined or stopped. */
function ActivityTitle({ title }: { title: ActivityRow['title'] }): ReactNode {
  const { text, failed, unrun } = title;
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

/** Whether some steps end on a live thought, whose own row has the moving dots. */
const endsThinking = (steps: readonly TranscriptRow[]): boolean => {
  const last = steps.at(-1);
  return last?.kind === 'thinking' && last.streaming;
};

/**
 * One turn's steps as a single line (chat, ask and code), a disclosure like a tool row, closed until the owner opens it.
 * While it runs, the pulsing dots of live thinking come before the step at work, as a live thought's do; opened, it
 * shows the steps as the transcript draws them unfolded (a lone thought as its text). Its chevron follows its words,
 * so the words start on the chat edge with the answer's.
 *
 * Opened while it runs, a long turn's steps push the line itself off the screen, so what it says stands at their end
 * too. A screen reader hears it once, from the line.
 */
function ActivityLine({ row, drawing }: { row: ActivityRow; drawing: Drawing }): ReactNode {
  return (
    <>
      <Collapsible
        className={`activity activity-${row.phase}`}
        chevronPosition="end"
        defaultIsOpen={false}
        trigger={
          <span className="activity-title">
            {row.phase === 'running' ? (
              <>
                <LiveDots />
                <span
                  className="activity-text"
                  title={row.title.whole ? tooltipInOrder(row.title.text) : row.title.text}
                >
                  {row.title.whole ? <InOrder text={row.title.text} /> : row.title.text}
                </span>
                {row.title.reading && <ReadingBar reading={row.title.reading} inButton />}
              </>
            ) : (
              <ActivityTitle title={row.title} />
            )}
          </span>
        }
      >
        {row.thought !== undefined ? (
          <p className="thinking-text">{row.thought}</p>
        ) : (
          <ol className="activity-steps">
            <Rows rows={row.steps} drawing={drawing} />
            {row.phase === 'running' && !endsThinking(row.steps) && (
              <li className="activity-live" aria-hidden="true">
                <LiveDots />
                <span className="activity-text">
                  {row.title.whole ? <InOrder text={row.title.text} /> : row.title.text}
                </span>
                {row.title.reading && <ReadingBar reading={row.title.reading} />}
              </li>
            )}
          </ol>
        )}
      </Collapsible>
      {row.changes && <ChangeChips changes={row.changes} session={drawing.session} folder={drawing.folder} />}
    </>
  );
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
 * when the owner meant to scroll. A click elsewhere or Escape clears the mark; that Escape is claimed, so it does not
 * also stop the turn, and one that something else claimed or that a menu over the page will close leaves the mark. The
 * listeners are on the document, so one pair serves every message and "elsewhere" includes the rest of the page.
 * Returns the undo.
 */
function markOnClick(
  list: HTMLElement,
  marked: { readonly current: string | undefined },
  setMarked: (next: (marked: string | undefined) => string | undefined) => void,
) {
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
    if (event.key !== 'Escape' || isImeKeyEvent(event) || marked.current === undefined) return;
    if (event.defaultPrevented || layerOpen(document)) return;
    event.preventDefault();
    setMarked(() => undefined);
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

/** The plan, each step on the tool rows' grid: its mark on the chat edge, then its words. */
function PlanList({ row }: { row: PlanRow }): ReactNode {
  return (
    <ul className="plan" aria-label="Plan">
      {row.steps.map((step, i) => (
        <li key={i} className={`mark-line step step-${step.status}`}>
          <span className="mark-slot" aria-hidden="true">
            {STEP_MARK[step.status]}
          </span>
          <span className="mark-line-text">
            <span className="sr-only">{STEP_WORDS[step.status]}: </span>
            {codeSpans(step.text).map((s, k) => (s.code ? <code key={k}>{s.text}</code> : s.text))}
          </span>
        </li>
      ))}
    </ul>
  );
}

/**
 * A thought, keyed on streaming so the row opens while it streams and folds once, when the thought is done. While it
 * streams, the pulsing dots of live thinking stand in the row's mark slot before its still words; once it is done the
 * slot goes, so "Thought for 4 s" starts on the chat edge with the rest of the turn's text. Its chevron is at the
 * row's end, as a tool row's is.
 */
function Thinking({ row }: { row: ThinkingRow }): ReactNode {
  return (
    <Collapsible
      key={String(row.streaming)}
      className="thinking"
      chevronPosition="end"
      defaultIsOpen={row.streaming}
      trigger={
        <span className="thinking-title">
          {row.streaming && (
            <span className="mark-slot" aria-hidden="true">
              <LiveDots />
            </span>
          )}
          {row.title}
        </span>
      }
    >
      <p className="thinking-text">{row.text}</p>
    </Collapsible>
  );
}

/**
 * The row under one message: Copy, what the conversation adds for it, the turn's stats under its answer, and its
 * time; the stats' card opens under the row. An aside before a tool call gets Copy alone, so each step of a turn
 * does not grow a full row; the turn's answer keeps everything.
 */
function MessageRowView({
  block,
  row,
  aside,
  stats,
  timeUnseen,
}: {
  block: MessageBlock;
  row: MessageRow;
  aside: boolean;
  stats?: StatsView;
  /** The divider above shows the time already (see ExchangeDivider). */
  timeUnseen?: boolean;
}): ReactNode {
  const { toggle, details } = useStatsDisclosure(stats);
  return (
    <>
      <MessageActions
        side={block.kind}
        copy={block.text}
        actions={aside ? undefined : row.actionsFor?.(block)}
        at={aside ? undefined : block.at}
        timeUnseen={timeUnseen}
        stats={toggle}
        now={row.now}
        locale={row.locale}
        onError={row.onError}
      />
      {details}
    </>
  );
}

/** Under the message the composer is editing: which one it is, in words as well as by the ring around it. */
function EditingMark(): ReactNode {
  return (
    <p className="editing-mark">
      <EditPencil aria-hidden="true" />
      Editing this message
    </p>
  );
}

/** The owner's message: the bubble, its images (this page's own, or else the saved ones), and the row under it. */
function UserMessage({ row, drawing }: { row: UserRow; drawing: Drawing }): ReactNode {
  return (
    <>
      <ChatMessage sender="user">
        <ChatMessageBubble className="user-bubble">{row.block.text}</ChatMessageBubble>
      </ChatMessage>
      {row.sent ? (
        <SentImages images={row.sent} />
      ) : (
        <SavedImages ids={row.block.images} gone={row.block.imagesGone} read={drawing.readSent} />
      )}
      {row.id === drawing.editing && <EditingMark />}
      <MessageRowView block={row.block} row={drawing.row} aside={false} timeUnseen={drawing.dated.has(row.id)} />
    </>
  );
}

/** One of quail's replies, with the row under it once it has finished with words. */
function AnswerMessage({ row, drawing }: { row: AnswerRow; drawing: Drawing }): ReactNode {
  return (
    <>
      <ChatMessage sender="assistant">
        <AnswerText
          text={row.block.text}
          streaming={row.block.streaming}
          watch={drawing.watch}
          fresh={drawing.arrived.has(row.id)}
          sources={row.sources}
        />
      </ChatMessage>
      {row.actions && <MessageRowView block={row.block} row={drawing.row} aside={row.aside} stats={row.stats} />}
    </>
  );
}

/**
 * Each tone's mark, the terminal's own (src/ui/components.tsx) but for the accent's. The accent is news about the
 * conversation itself (it was reopened from its last save), so it gets a clock turning back rather than the info dot,
 * which read as a stray full stop before the words.
 */
const LINE_MARK: Record<LineTone, ReactNode> = {
  warn: '▲',
  info: '·',
  accent: <ClockRotateRight className="system-line-icon" />,
  ok: '✓',
  error: '✗',
};

/** What a screen reader hears before a line's words, as mark and colour are for the eye: plain news has none. */
const LINE_WORD: Partial<Record<LineTone, string>> = { warn: 'Warning', ok: 'Done', error: 'Error' };

/** The icon a notice's topic draws in place of its tone's mark. */
const TOPIC_MARK: Record<NoticeTopic, ReactNode> = {
  thinking: <Brain className="system-line-icon" />,
};

/**
 * A line quail adds to the conversation (a notice, a compaction, a switch of model), drawn with its
 * tone's mark (or its topic's icon) on the chat's edge, where the messages start, then its words in the tone's colour.
 * It has no chevron slot: on the tool rows' grid it stood indented from the chat it speaks about. Centred grey
 * paragraphs all looked alike, so a reply that hit the token limit read like a routine note; the mark and colour tell
 * them apart. A notice with a chip is drawn as the chip instead (SystemChip).
 */
function SystemLine({ row }: { row: SystemRow }): ReactNode {
  const mark = row.topic ? TOPIC_MARK[row.topic] : LINE_MARK[row.tone];
  const word = LINE_WORD[row.tone];
  if (row.chip) return <SystemChip label={row.chip} text={row.text} tone={row.tone} mark={mark} />;
  return (
    <p className={`mark-line system-line-${row.tone}`}>
      <span className="mark-slot" aria-hidden="true">
        {mark}
      </span>
      <span className="mark-line-text">
        {word && <span className="sr-only">{`${word}: `}</span>}
        {row.text}
      </span>
    </p>
  );
}

/**
 * News quail handled on its own, as a small chip on the chat's edge: its mark and short label, with the whole
 * explanation as the tooltip and, for a screen reader, after the label. The sentence it stands for ("Switching
 * thinking for one step made … re-read the whole conversation…") read like a problem every time quail adjusted itself.
 */
function SystemChip(props: { label: string; text: string; tone: LineTone; mark: ReactNode }): ReactNode {
  return (
    <p className={`system-chip-line system-line-${props.tone}`}>
      <span className="system-chip" title={props.text}>
        <span className="system-chip-mark" aria-hidden="true">
          {props.mark}
        </span>
        {props.label}
        <span className="sr-only">: {props.text}</span>
      </span>
    </p>
  );
}

/**
 * quail's words. Only an answer that streams while the page watches live passes cuts, so its words fade in as they
 * arrive; a finished one renders as it always did. `fresh` says the answer itself arrived live, so the words it first
 * shows with are new as well. `sources` link its citations (the row's, see sourcesForAnswer).
 */
function AnswerText(o: {
  text: string;
  streaming: boolean;
  watch?: string;
  fresh?: boolean;
  sources?: readonly Source[];
}): ReactNode {
  const { text, streaming } = o;
  const ref = useRef<HTMLDivElement>(null);
  const cuts = useArrivals(ref, text, streaming ? o.watch : undefined, o.fresh);
  return (
    <div ref={ref} className={streaming ? 'assistant streaming' : 'assistant'}>
      <Markdown text={text} cuts={streaming ? cuts : undefined} sources={o.sources} />
    </div>
  );
}

/** A tool call's row, with the drop-in of one that arrived live. */
function ToolCall({ call, drawing }: { call: ToolCallRow; drawing: Drawing }): ReactNode {
  return <ToolLine call={call} arrived={drawing.arrived.has(call.id)} drawing={drawing} />;
}

/** Opens a path of a row's card in the conversation's Changes pane, for the files the turn changed (changedFile). */
function openerIn({ card, changes }: DetailCard, { session, folder }: Drawing): FileOpener | undefined {
  if (!changes) return undefined;
  const from = card.kind === 'problems' ? 'any' : 'same';
  const paths = changes.files.map((file) => file.path);
  return (path) => {
    const file = changedFile(path, paths, folder, from);
    return file === undefined ? undefined : () => showDiffFile(session, file, changes.scope);
  };
}

/** The card an opened tool row shows in place of its text, under the whole call when the row cuts that short. */
function RowCard({ call, detail, drawing }: { call: ToolCallRow; detail: DetailCard; drawing: Drawing }): ReactNode {
  return (
    <>
      {detail.call && (
        <pre className="tool-more">
          <MoreText call={call} text={detail.call} />
        </pre>
      )}
      <CardView
        card={detail.card}
        slot={{ place: 'detail', output: detail.output }}
        openerFor={openerIn(detail, drawing)}
        now={drawing.row.now}
        locale={drawing.row.locale}
      />
    </>
  );
}

/**
 * A run of tool calls folded into one line (work; see foldRun): what they did ("Searched once, read 1 file,
 * ran 1 command") on the rows' grid after its ring on the timeline, in its calls' kind when they are all one kind and
 * neutral when they are mixed, their time together, then the chevron at the far edge. It is a disclosure like a tool row, closed until the
 * owner opens it, and opened it shows the calls' rows with the asides said between them, each drawn as an aside is
 * (its row of buttons left off, see foldPiece).
 */
function ToolRun({ piece, drawing }: { piece: Extract<ToolPiece, { kind: 'run' }>; drawing: Drawing }): ReactNode {
  return (
    <div className="tool" data-kind="tool-run" data-tool-kind={piece.stepKind}>
      <Collapsible
        chevronPosition="end"
        defaultIsOpen={false}
        trigger={
          <span className="tool-row">
            <span className="mark-slot" aria-hidden="true">
              <span className="tool-ring">
                <KindIcon kind={piece.stepKind} />
              </span>
            </span>
            <span className="tool-cell tool-run-words">{piece.words}</span>
            {piece.time && <span className="tool-cell tool-time">{piece.time}</span>}
          </span>
        }
      >
        <div className="tool-run-calls">
          {piece.steps.map((s) =>
            s.kind === 'call' ? (
              <ToolCall key={s.call.id} call={s.call} drawing={drawing} />
            ) : (
              <div key={s.answer.id} className="tool-run-aside">
                <AnswerMessage row={s.answer} drawing={drawing} />
              </div>
            ),
          )}
        </div>
      </Collapsible>
    </div>
  );
}

/**
 * How a finished call that did not simply succeed is marked, as the terminal marks it (src/ui/components.tsx): a
 * triangle for one that did its job but left a failed check (an edit that left compiler errors), a cross for one that
 * failed. They stand in its ring in place of its kind's icon, so they differ from a done step by shape, not only by
 * colour; the stylesheet colours the ring by the row.
 */
const TROUBLE_MARK = {
  warning: { glyph: '▲', word: 'Check failed' },
  error: { glyph: '✗', word: 'Failed' },
} as const;

/** The icon each kind of step holds in its ring: a file, a magnifier, a terminal, a pencil; any other has a dot. */
const KIND_ICON: Record<Exclude<StepKind, 'other'>, AppIcon> = {
  read: Page,
  search: Search,
  run: Terminal,
  edit: EditPencil,
};

/** A step kind's icon, drawn at the ring's size by the stylesheet. */
function KindIcon({ kind }: { kind: StepKind }): ReactNode {
  if (kind === 'other') return <span className="tool-dot" />;
  const Glyph = KIND_ICON[kind];
  return <Glyph className="tool-icon" />;
}

/** What a row opens to: the call, as its row says it, then what it reported, which reads as its own language does. */
function MoreText({ call, text = '' }: { call: ToolCallRow; text?: string }): ReactNode {
  const said = `${call.name} ${call.label}`;
  if (!showsWhole(call.name) || !text.startsWith(said)) return text;
  return (
    <>
      <InOrder text={said} />
      {text.slice(said.length)}
    </>
  );
}

/** What a step's state is called for a screen reader, after its ring. */
const STATE_WORD: Partial<Record<ToolCallRow['state'], string>> = { done: 'Done', stopped: 'Stopped' };

/**
 * A step's mark on the turn's timeline: a ring in its kind's colour holding its kind's icon, hollow once the step is
 * done and filled while it runs or waits (the stylesheet draws both by the row), or a trouble mark in the status
 * colour (TROUBLE_MARK). The ring is drawn for the eye; a screen reader hears the step's state in words, except while
 * it runs, when its verb says so ("Running npm install", "Reading a.ts", toolRowVerb).
 */
function StepMark({ call }: { call: ToolCallRow }): ReactNode {
  const { state } = call;
  const trouble = state === 'warning' || state === 'error' ? TROUBLE_MARK[state] : undefined;
  const word = trouble?.word ?? (call.waiting ? 'Waiting for your answer' : STATE_WORD[state]);
  return (
    <span className="mark-slot">
      <span className="tool-ring" aria-hidden="true">
        {trouble ? trouble.glyph : <KindIcon kind={call.kind} />}
      </span>
      {word && <span className="sr-only">{word}</span>}
    </span>
  );
}

/**
 * One tool call, a step on the turn's timeline, its mark on the chat edge where the messages start. A row with
 * something more to show is a Collapsible whose trigger holds the cells and ends in the chevron; one without is a
 * plain row with the same cells and an empty slot the width of the chevron at its end, so the times of both line up.
 * It leads with a plain verb, and the tool's own name is the row's tooltip and heads what it opens to. A tooltip
 * reaches neither the keyboard nor touch, and a plain row takes no focus, so the name is also said after the verb for
 * a screen reader. Nothing in it moves while it runs: its filled ring says it is at work, and the busy line under the
 * turn moves.
 *
 * The cells come in two groups: the call (the verb and what it acted on) and its result (what it reported and its
 * time). A wide window lays the cells out as one line and the groups draw nothing; on a phone the result goes under
 * the call when the two don't fit, whole, rather than being cut to make room for the time (app.css).
 *
 * It opens to its card where it has one. That is first drawn when the row opens and then kept, with whatever the
 * reader sorted or opened in it: a search can hold 200 lines, and a long turn many searches nobody opens.
 */
function ToolLine({ call, arrived, drawing }: { call: ToolCallRow; arrived?: boolean; drawing: Drawing }): ReactNode {
  const [open, setOpen] = useState(false);
  const [opened, setOpened] = useState(false);
  const onOpenChange = (isOpen: boolean) => {
    setOpen(isOpen);
    if (isOpen) setOpened(true);
  };
  const className = `tool tool-${call.state}${call.waiting ? ' tool-waiting' : ''}${arrived ? ' step-in' : ''}`;
  const cells = (
    <>
      <StepMark call={call} />
      <span className="tool-call">
        <span className="tool-cell tool-verb">
          {call.verb}
          {call.sayName && <span className="sr-only"> ({call.name})</span>}
        </span>
        {call.label && (
          <span className="tool-cell tool-label">
            <CallLabel tool={call.name} label={call.label} />
          </span>
        )}
      </span>
      <span className="tool-result">
        <span className="tool-cell tool-detail">{call.detail}</span>
        {call.time && <span className="tool-cell tool-time">{call.time}</span>}
      </span>
    </>
  );
  if (call.more === undefined && !call.detailCard) {
    return (
      <div className={className} data-kind="tool" data-tool={call.name} data-tool-kind={call.kind}>
        <div className="tool-row" title={withoutReversal(call.name)}>
          {cells}
          <span className="chevron-slot" aria-hidden="true" />
        </div>
      </div>
    );
  }
  return (
    <div className={className} data-kind="tool" data-tool={call.name} data-tool-kind={call.kind}>
      <Collapsible
        chevronPosition="end"
        isOpen={open}
        onOpenChange={onOpenChange}
        trigger={
          <span className="tool-row" title={withoutReversal(call.name)}>
            {cells}
          </span>
        }
      >
        {call.detailCard ? (
          opened && <RowCard call={call} detail={call.detailCard} drawing={drawing} />
        ) : (
          <pre className="tool-more">
            <MoreText call={call} text={call.more} />
          </pre>
        )}
      </Collapsible>
    </div>
  );
}
