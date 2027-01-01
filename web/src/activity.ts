import { ALLOWS, type Block } from '../../src/interaction/blocks';
import { callLabel, showsWhole } from '../../src/interaction/calllabel';
import { cardPlacement, type MergedCard, mergeCards } from '../../src/interaction/card';
import type { FinanceDisplay } from '../../src/interaction/finance';
import type { MapDisplay, MapPoint } from '../../src/interaction/map';
import { UNRUN_SUMMARIES } from '../../src/interaction/refusals';
import { INTERRUPTED_NOTE } from '../../src/interaction/strip';
import type { WeatherDisplay } from '../../src/interaction/weather';
import { countOf } from '../../src/util/count';
import { withoutReversal } from '../../src/util/text';

/**
 * What a turn does on the way to its answer: a thought, a tool call, or an aside said before a tool call ("Let me
 * look."). A card the owner allowed is one too (allowedCard): it stands before the step it allowed.
 */
export type Step = Extract<Block, { kind: 'thinking' | 'tool' | 'assistant' | 'approval' }>;

/**
 * One turn's steps, folded into a single line of the transcript. `id` comes from the first step, so the line is the
 * same row as the turn grows and stays open if the owner opened it.
 */
export interface Activity {
  kind: 'activity';
  id: string;
  turnId: string;
  steps: Step[];
  /** Set on the one line that says what a live turn is doing (withCurrent), and whether it waits for the owner. */
  current?: 'running' | 'waiting';
}

/**
 * Whether a conversation in this mode folds each turn's steps into one line. Chat, ask and code are for reading the
 * answer: a turn that reads ten files and thinks between each drew a row for every one, which buried the answer, so
 * the steps open from one line and a failed one is counted on it in the error colour. Work still shows every step.
 */
export function foldsActivity(mode: string): boolean {
  return mode === 'chat' || mode === 'ask' || mode === 'code';
}

type Approval = Extract<Block, { kind: 'approval' }>;

/**
 * An approval the owner allowed: a step like the call it allowed, which says what was done. An approved plan is not
 * one: no step says what is in it, and the owner reads it again while it is carried out.
 */
const allowedCard = (block: Block): block is Approval =>
  block.kind === 'approval' &&
  block.question === undefined &&
  block.tool !== 'exit_plan' &&
  ALLOWS.has(block.answer ?? '');

/**
 * A card that is settled and says something no step does: a decline, whose note must stay in view, one that timed out,
 * an approved plan, or an answered question. It keeps a row of its own, and parts the turn's line there, so what came before it reads
 * before it and what came after reads after.
 */
const standingCard = (block: Block): block is Approval =>
  block.kind === 'approval' && block.answer !== undefined && !allowedCard(block);

/** One turn in the stretches its standing cards part it into, each ending with its card. */
function stretches(turn: readonly Block[]): Block[][] {
  const out: Block[][] = [[]];
  for (const block of turn) {
    out[out.length - 1].push(block);
    if (standingCard(block)) out.push([]);
  }
  return out.filter((stretch) => stretch.length > 0);
}

/** The blocks of one turn, from the owner's message (or the turn's first block) up to the next one. */
function turns(blocks: Block[]): Block[][] {
  const out: Block[][] = [];
  for (const block of blocks) {
    const turn = out.at(-1);
    if (!turn || block.kind === 'user' || block.turnId !== turn[0].turnId) out.push([block]);
    else turn.push(block);
  }
  return out;
}

type Reply = Extract<Block, { kind: 'assistant' }>;
const isReply = (block: Block): block is Reply => block.kind === 'assistant';

/**
 * Whether a block is a call of the plan tool that only echoes the plan list drawn for its turn: a call named `plan`
 * that has not failed, in a turn that has a plan block among `blocks` (the turn's, or the whole transcript's). Its
 * row ("plan 4 steps · 0/4 done") would only repeat the list, so it is neither a row of the transcript nor a step of
 * a folded line. A failed call stays, since the list shows nothing of a failure, and so does a call in a turn with no
 * plan list: there it may be an MCP server's tool of that name, in a mode with no plan tool of quail's own.
 */
export function echoesPlan(block: Block, blocks: readonly Block[]): boolean {
  if (block.kind !== 'tool' || block.name !== 'plan' || block.state === 'error') return false;
  return blocks.some((b) => b.kind === 'plan' && b.turnId === block.turnId);
}

/**
 * A reply with no words whose only calls were of the plan tool, in a turn with a plan list: it led to nothing but
 * calls that echo the list (echoesPlan), so it is no step either. A live reply that only calls tools is a block of
 * its own, and as a step it would give a turn that only planned a line with nothing in it.
 */
const onlyPlans = (block: Block, turn: readonly Block[]): boolean =>
  isReply(block) &&
  block.text.trim() === '' &&
  block.toolCalls.length > 0 &&
  block.toolCalls.every((name) => name === 'plan') &&
  turn.some((b) => b.kind === 'plan');

/**
 * A reply with something of its own to read. The note the engine ends an interrupted reply with does not count: a
 * conversation reopened from its save has that note as a reply of its own after the tool call that was cut off.
 */
const saysSomething = (block: Block): block is Reply =>
  isReply(block) && block.text.trim() !== '' && block.text.trim() !== INTERRUPTED_NOTE;

/** The longest aside: about three lines of the reading column. Longer than this, a reply is worth reading. */
const ASIDE_MAX = 240;

/** A blank line, a heading, a list item, a code fence or a table row: the marks of a reply with structure. */
const STRUCTURE = /\n[ \t]*\n|^[ \t]*(#{1,6}[ \t]|[-*+][ \t]|\d+[.)][ \t]|```|~~~|\|)/m;

/**
 * Whether words said before a tool call are an aside ("Let me look at the report.") and not an answer: one short
 * paragraph with no heading, list, code block or table. A model can answer in full and call a tool in the same
 * message (the answer, then "save a note"), and that answer must never be folded away as a step.
 */
export function isNarration(text: string): boolean {
  const words = text.trim();
  return words !== '' && words.length <= ASIDE_MAX && !STRUCTURE.test(words);
}

/**
 * The replies of one turn that are steps on the way to its answer. A reply is one when it led to a tool call (it
 * says so itself: a live reply lists its calls; or a tool call follows it in the turn: a conversation reopened from
 * its save has no lists, only the order) and has no words or only an aside. When the turn is over and nothing else
 * of it says anything, its last aside is what quail had to say (the turn was interrupted, or the reply after the
 * tool call was empty), so that one is not a step. While the turn runs, the answer may still be on its way.
 */
function asidesOf(turn: Block[], running: boolean): Reply[] {
  const lastTool = turn.findLastIndex((b) => b.kind === 'tool');
  const asides = turn.filter(
    (b, i): b is Reply =>
      isReply(b) && (b.toolCalls.length > 0 || i < lastTool) && (b.text.trim() === '' || isNarration(b.text)),
  );
  if (running || turn.some((b) => saysSomething(b) && !asides.includes(b))) return asides;
  const last = asides.findLast(saysSomething);
  return asides.filter((b) => b !== last);
}

/**
 * The ids of the replies that are asides before a tool call, by the rule the fold uses (see asidesOf). The
 * transcript draws these with less under them than an answer gets, folded or not.
 */
export function asideIds(blocks: Block[], live = false): Set<string> {
  const all = turns(blocks);
  const asides = all.flatMap((turn, t) => asidesOf(turn, live && t === all.length - 1));
  return new Set(asides.filter(saysSomething).map((b) => b.id));
}

/**
 * The transcript with each turn's steps folded into one activity line, placed where the turn's first step was.
 * Thoughts, tool calls and the cards the owner allowed are always steps; a reply is one when it is an aside before a
 * tool call (see asidesOf). Everything else keeps its place: the owner's message, the answer (also one that called a
 * tool), and the rows that are never folded (a card that waits, a notice, the plan, a command's output, compaction, an
 * escalation). A declined card or an answered question parts the line in two (see stretches). A call that only echoes the
 * plan list is left out altogether (see echoesPlan), with the reply that made it when that reply did nothing else.
 * A turn with no steps is returned as it is. `live` says a turn is running, which can only be the newest.
 */
export function foldActivity(blocks: Block[], live = false): (Block | Activity)[] {
  const all = turns(blocks);
  return all.flatMap((turn, t) => {
    const latest = t === all.length - 1;
    const asides = asidesOf(turn, live && latest);
    const leftOut = (b: Block) => echoesPlan(b, turn) || onlyPlans(b, turn);
    const isStep = (b: Block): b is Step =>
      !leftOut(b) && (b.kind === 'thinking' || b.kind === 'tool' || allowedCard(b) || asides.includes(b as Reply));
    const rows = stretches(turn).flatMap((stretch) =>
      foldStretch(
        stretch.filter((b) => !leftOut(b)),
        isStep,
      ),
    );
    return latest ? withCurrent(rows) : rows;
  });
}

/** One stretch of a turn with its steps in one activity line, at the place of the first; as it is with no steps. */
function foldStretch(blocks: Block[], isStep: (b: Block) => b is Step): (Block | Activity)[] {
  const steps = blocks.filter(isStep);
  // A card alone is not worth a line: the call it allowed is on its way.
  if (steps.every((b) => b.kind === 'approval')) return blocks;
  const { id, turnId } = steps[0];
  const activity: Activity = { kind: 'activity', id: `activity:${id}`, turnId, steps };
  return blocks.flatMap((block): (Block | Activity)[] => {
    if (block === steps[0]) return [activity];
    return isStep(block) ? [] : [block];
  });
}

/** A step going on now: a tool that runs, or a thought that streams. */
const atWork = (step: Step): boolean =>
  (step.kind === 'tool' && step.state === 'running') || (step.kind === 'thinking' && step.streaming);

/** A row that can follow the turn's line and leave it the last thing to read: the short plan, a reply with no words. */
const readsPast = (row: Block | Activity): boolean =>
  row.kind === 'plan' || (row.kind === 'assistant' && !saysSomething(row));

/**
 * The newest turn's rows with its current line marked: at most one, so one line moves. That is the line with a step at
 * work, wherever it is (a subagent's declined card, a notice or a command's output can stand under its step). With
 * none at work it is the last line, if the turn ends on it (or waits for the owner): with a card, a notice or an
 * answer after it the line may be off the screen, so it is a summary and the busy line under them moves (busyLineOf
 * in web/src/phase.ts).
 */
function withCurrent(rows: (Block | Activity)[]): (Block | Activity)[] {
  const waiting = rows.some((row) => row.kind === 'approval' && row.answer === undefined);
  const lines = rows.filter((row) => row.kind === 'activity');
  const end = rows.findLast((row) => !readsPast(row));
  const current =
    lines.findLast((line) => line.steps.some(atWork)) ?? (waiting ? lines.at(-1) : lines.find((line) => line === end));
  return rows.map((row) => (row === current ? { ...current, current: waiting ? 'waiting' : 'running' } : row));
}

type ToolStep = Extract<Step, { kind: 'tool' }>;
const isTool = (step: Step): step is ToolStep => step.kind === 'tool';

/**
 * What an activity line is doing. Only the current line (withCurrent), while a turn is live, is anything but done:
 * `waiting` while an approval of the turn has no answer (quail is not working then, the owner is deciding), and
 * `running` otherwise. A line that is done reads as a summary.
 */
export function activityPhase(activity: Activity, live: boolean): 'running' | 'waiting' | 'done' {
  return (live && activity.current) || 'done';
}

/** The tool call the model is writing: the tool, and its label (the file) once that is known. */
export interface Draft {
  name: string;
  label?: string;
}

/**
 * What the line names while it runs, in the words the step's own row leads with (toolRowVerb): the tool at work
 * ("Running npm test…"), the call the model is writing (`draft`), or "Thinking…" while a thought streams and between
 * steps, when the model is deciding what to do next. All of it, however long: the stylesheet cuts it to one line.
 */
export function currentStep(steps: Step[], draft?: Draft): string {
  const running = stepAtWork(steps);
  if (running) return stepWords(running.name, running.label);
  return draft ? draftWords(draft) : 'Thinking…';
}

/** Whether that line names a command or a changed file, whose words are drawn in the order they are written. */
export function namesWhole(steps: Step[], draft?: Draft): boolean {
  const named = stepAtWork(steps) ?? draft;
  return named !== undefined && showsWhole(named.name);
}

/** The first tool still running. */
const stepAtWork = (steps: Step[]): ToolStep | undefined =>
  steps.find((s): s is ToolStep => isTool(s) && s.state === 'running');

/** A running tool's verb and what it acts on, on one line. */
function stepWords(name: string, label = ''): string {
  const given = callLabel(name, label).trim().replace(/\s+/g, ' ');
  return `${`${toolRowVerb(name, 'running', given)} ${given}`.trim()}…`;
}

/**
 * How the page says the model is writing a tool call. A file being written is what takes the time, so it is named as
 * its row will be; the arguments of any other call are short, and saying it runs already would not be true.
 */
export function draftWords(draft: Draft): string {
  if (draft.name === 'write_file' || draft.name === 'edit_file') return stepWords(draft.name, draft.label || 'a file');
  if (draft.name === 'run_command') return 'Writing a command…';
  if (draft.name === 'plan' || draft.name === 'exit_plan') return 'Writing a plan…';
  return 'Preparing the next step…';
}

/**
 * Where a tool call stands, for the verb its row leads with: running, done (it ran, whatever came of it), or unrun:
 * the owner declined it, quail refused it, or it was stopped before it ran (UNRUN_SUMMARIES), so a past tense would
 * claim what never happened.
 */
export type CallPhase = 'running' | 'done' | 'unrun';

/**
 * Whether the owner stopped a call: before it ran ("interrupted"), or while it did (run_command's "interrupted · 12
 * lines", src/tools/shell.ts). The engine ends both as failed calls, but nothing went wrong.
 */
export const wasStopped = (t: { state: ToolStep['state']; summary?: string }): boolean =>
  t.state === 'error' && /^interrupted(?: · |$)/.test(t.summary ?? '');

/** A tool call's phase (see CallPhase). */
export function callPhase(t: ToolStep): CallPhase {
  if (t.state === 'running') return 'running';
  return t.state === 'error' && t.summary !== undefined && UNRUN_SUMMARIES.has(t.summary) ? 'unrun' : 'done';
}

/**
 * What a tool row leads with, in place of the tool's name: a plain verb, as the activity line words what a turn did.
 * Each tool has the words for while it runs, once it has run, and for a call that never ran, which reads as what it
 * would have done ("Edit src/a.ts", declined); its object is the row's label ("Read" then `src/parser.ts`).
 */
const TOOL_VERBS: Record<string, Readonly<Record<CallPhase, string>>> = {
  read_file: { running: 'Reading', done: 'Read', unrun: 'Read' },
  list_dir: { running: 'Listing', done: 'Listed', unrun: 'List' },
  grep: { running: 'Searching for', done: 'Searched for', unrun: 'Search for' },
  edit_file: { running: 'Editing', done: 'Edited', unrun: 'Edit' },
  write_file: { running: 'Writing', done: 'Wrote', unrun: 'Write' },
  run_command: { running: 'Running', done: 'Ran', unrun: 'Run' },
  web_search: { running: 'Searching the web for', done: 'Searched the web for', unrun: 'Search the web for' },
  fetch_url: { running: 'Reading', done: 'Read', unrun: 'Read' },
  generate_image: { running: 'Making a picture of', done: 'Made a picture of', unrun: 'Make a picture of' },
  browser: { running: 'In the browser:', done: 'In the browser:', unrun: 'In the browser:' },
  ask_expert: { running: 'Asking the expert', done: 'Asked the expert', unrun: 'Ask the expert' },
  code_nav: { running: 'Looking up', done: 'Looked up', unrun: 'Look up' },
  api_docs: { running: 'Looking up', done: 'Looked up', unrun: 'Look up' },
  calculate: { running: 'Calculating', done: 'Calculated', unrun: 'Calculate' },
  graph: { running: 'Drawing a graph of', done: 'Drew a graph of', unrun: 'Draw a graph of' },
  quote: { running: 'Looking up', done: 'Looked up', unrun: 'Look up' },
  company: { running: 'Looking up', done: 'Looked up', unrun: 'Look up' },
  location: { running: 'Finding', done: 'Found', unrun: 'Find' },
  now: { running: 'Checking the time in', done: 'Checked the time in', unrun: 'Check the time in' },
  plan: { running: 'Planning', done: 'Planned', unrun: 'Plan' },
};

/** How a tool quail has no verb for is worded: as using it by name. */
const USE: Readonly<Record<CallPhase, string>> = { running: 'Using', done: 'Used', unrun: 'Use' };

/**
 * The verb a tool row leads with, in the call's phase: a tool of quail's own by what it does, any other (an MCP
 * server's, a memory or notes action whose label is its own verb) as using it by name. With no `label` to act on, the
 * verb drops the word that leads into one: "Checked the time in" Tokyo, but "Checked the time". The model can call a
 * tool that doesn't exist, by any name, so a name reads in the order it is written.
 */
export function toolRowVerb(name: string, phase: CallPhase, label: string): string {
  const verb = TOOL_VERBS[name]?.[phase];
  if (verb === undefined) return `${USE[phase]} ${withoutReversal(name)}`;
  return label.trim() ? verb : verb.replace(/ (?:for|of|in)$/, '');
}

/** Whether a tool row's verb says nothing of the tool, so its name is said beside it (see toolRowVerb). */
export const verbHidesName = (name: string): boolean => name in TOOL_VERBS;

const times = (n: number): string => (n === 1 ? '' : ` ${n} times`);
const often = (n: number): string => (n === 1 ? 'once' : n === 2 ? 'twice' : `${n} times`);

/** The file an edit changed: its label is the path, with "(2 edits)" after it when one call made several. */
export const editedPath = (label: string) => label.replace(/ \(\d+ edits?\)$/, '');

/**
 * How each tool quail words is said in a summary, most telling first: what it did, given its calls. Reads, edits and
 * writes count the files, so the same file read twice is one file read.
 */
const DEEDS: readonly [name: string, said: (calls: ToolStep[]) => string][] = [
  ['web_search', (calls) => `searched the web${times(calls.length)}`],
  ['generate_image', (calls) => `made ${countOf(calls.length, 'picture', 'pictures')}`],
  ['ask_expert', (calls) => `asked the expert ${often(calls.length)}`],
  ['fetch_url', (calls) => `read ${countOf(calls.length, 'page', 'pages')}`],
  ['browser', (calls) => `used the browser${times(calls.length)}`],
  ['quote', (calls) => `looked up ${countOf(calls.length, 'quote', 'quotes')}`],
  ['company', (calls) => `looked up ${countOf(calls.length, 'company', 'companies')}`],
  ['grep', (calls) => `searched ${often(calls.length)}`],
  ['read_file', (calls) => `read ${countOf(new Set(calls.map((c) => c.label)).size, 'file', 'files')}`],
  ['list_dir', (calls) => `listed ${countOf(calls.length, 'folder', 'folders')}`],
  ['edit_file', (calls) => `edited ${countOf(new Set(calls.map((c) => editedPath(c.label))).size, 'file', 'files')}`],
  ['write_file', (calls) => `wrote ${countOf(new Set(calls.map((c) => c.label)).size, 'file', 'files')}`],
  ['run_command', (calls) => `ran ${countOf(calls.length, 'command', 'commands')}`],
];
const WORDED = new Set(DEEDS.map(([name]) => name));

/** What the tools did, most telling first: the tools quail words (DEEDS), then the others by name. */
function deeds(tools: ToolStep[]): string[] {
  const out: string[] = [];
  for (const [name, said] of DEEDS) {
    const calls = tools.filter((t) => t.name === name);
    if (calls.length > 0) out.push(said(calls));
  }
  const others = new Map<string, number>();
  for (const t of tools) if (!WORDED.has(t.name)) others.set(t.name, (others.get(t.name) ?? 0) + 1);
  // More than two other kinds would not fit the line, so they are counted.
  if (others.size > 2) out.push(`used ${others.size} ${out.length > 0 ? 'other ' : ''}tools`);
  else for (const [name, n] of others) out.push(`used ${withoutReversal(name)}${times(n)}`);
  return out;
}

/** What some tool calls did, as a sentence: "Searched once, read 1 file, ran 1 command". */
export function deedsSentence(tools: ToolStep[]): string {
  const said = deeds(tools).join(', ');
  return said === '' ? '' : said[0].toUpperCase() + said.slice(1);
}

/** The least run of tool calls that folds into one line (see foldRun). */
export const RUN_FOLDS = 3;

/**
 * A step of a run as code and work draw it: a tool call, or an aside said before one ("Let me look at the views.").
 * The local model narrates before nearly every pair of calls, so a run that only counted calls would be cut into
 * pieces too short to fold by its own asides.
 */
export type RunStep = ToolStep | Reply;

/** A piece of a run as code and work draw it: steps folded into one line, or a step on its own row. */
export type RunPiece = { kind: 'fold'; steps: RunStep[] } | { kind: 'step'; step: RunStep };

/**
 * A run of tool calls and the asides between them where every step is a row (code and work), folded so ten reads in
 * a row do not push the answer off the screen. Only the calls count toward a fold: in a run of RUN_FOLDS calls or
 * more, those that finished cleanly become one line that says what they did (deedsSentence) and opens to their rows,
 * with the asides among them in their order, in the place of the first step that folds. A call that failed (✗), left
 * a failed check (▲) or is still running keeps a row of its own, in its order, so it stands out. A run with fewer
 * calls, or fewer than two clean calls to fold (a line for one call would only be another row), is all rows.
 *
 * `holdNewestAside` keeps the run's last aside out of the line, on its row after it: while a turn runs, that aside
 * says what quail is doing now.
 */
export function foldRun(run: readonly RunStep[], holdNewestAside = false): RunPiece[] {
  const calls = run.filter((s) => s.kind === 'tool');
  const rows = run.map((step): RunPiece => ({ kind: 'step', step }));
  if (calls.length < RUN_FOLDS || calls.filter((c) => c.state === 'done').length < 2) return rows;
  const held = holdNewestAside ? run.findLast(isReply) : undefined;
  const folds = (s: RunStep) => s !== held && (s.kind === 'assistant' || s.state === 'done');
  const first = run.findIndex(folds);
  return [
    ...rows.slice(0, first),
    { kind: 'fold', steps: run.filter(folds) },
    ...rows.slice(first).filter((p) => p.kind === 'step' && !folds(p.step)),
  ];
}

const stepsThat = (n: number, what: string): string => (n === 0 ? '' : `${countOf(n, 'step')} ${what}`);

/**
 * How long quail thought, as a folded thought and an activity line say it: in whole seconds ("Thought for 4 s"),
 * minutes past sixty, and "Thought for a moment" under a second, where a count of seconds would be noise. Undefined
 * when the length is not known (its frames carried no times).
 */
export function thoughtWords(ms: number | undefined): string | undefined {
  if (ms === undefined) return undefined;
  if (ms < 1000) return 'Thought for a moment';
  const whole = Math.round(ms / 1000);
  if (whole < 60) return `Thought for ${whole} s`;
  const seconds = whole % 60;
  return `Thought for ${Math.floor(whole / 60)} min${seconds ? ` ${seconds} s` : ''}`;
}

/** How long a turn's thoughts took together, from those whose length is known; undefined when none is. */
function thinkingMs(steps: Step[]): number | undefined {
  const known = steps.flatMap((s) => (s.kind === 'thinking' && s.ms !== undefined ? [s.ms] : []));
  return known.length ? known.reduce((a, b) => a + b, 0) : undefined;
}

/**
 * The line's words once the turn has its answer: what the steps did ("Searched the web 3 times, read 2 pages"), or
 * how long it thought when no tool was called ("Thought for 4 s", or "Thought for a moment" when that is not known).
 * Only a step that finished counts as done, a warning among them: a page that failed to load or was declined was not
 * read, so `text` is empty when nothing finished.
 *
 * What did not finish is said beside it, so the closed line shows it. `failed` is what went wrong on its own and is
 * drawn as an error. `unrun` is what the owner did: a declined approval ends its tool call with the summary
 * "declined", and a call stopped before or while it ran with "interrupted" (wasStopped; a step still marked running
 * in a line that is no longer running was cut off with its turn); those are no error, so they are drawn like the rest of the line.
 */
export function activitySummary(steps: Step[]): { text: string; failed?: string; unrun?: string } {
  const tools = steps.filter(isTool);
  if (tools.length === 0) return { text: thoughtWords(thinkingMs(steps)) ?? 'Thought for a moment' };
  // A warning step did its job (an edit that left a failed check): it counts as done, not as failed.
  const said = deedsSentence(tools.filter((t) => t.state === 'done' || t.state === 'warning'));
  const count = (test: (t: ToolStep) => boolean) => tools.filter(test).length;
  const failed = stepsThat(
    count((t) => t.state === 'error' && t.summary !== 'declined' && !wasStopped(t)),
    'failed',
  );
  const unrun = [
    stepsThat(
      count((t) => t.state === 'error' && t.summary === 'declined'),
      'declined',
    ),
    stepsThat(
      count((t) => t.state === 'running' || wasStopped(t)),
      'stopped',
    ),
  ]
    .filter(Boolean)
    .join(', ');
  return {
    text: said,
    ...(failed ? { failed } : {}),
    ...(unrun ? { unrun } : {}),
  };
}

/** A map a turn shows: the tool row it came from, whose id keys the drawing, and the map. */
export interface TurnMap {
  id: string;
  map: MapDisplay;
}

/** Every place a map marks: its points and where it measured from. */
const placesOf = (map: MapDisplay): MapPoint[] => [...map.points, ...(map.origin ? [map.origin] : [])];

/** Two places within about a metre of each other are one place. */
const samePlace = (a: { lat: number; lon: number }, b: { lat: number; lon: number }) =>
  Math.abs(a.lat - b.lat) < 1e-5 && Math.abs(a.lon - b.lon) < 1e-5;

/** Whether showing `kept` in place of `dropped` would lose the hours and phone a search found for it. */
const losesDetails = (dropped: MapPoint, kept: MapPoint) => dropped.details !== undefined && kept.details === undefined;

/** Whether every place of `inner` is on `outer`. A route covers its stops even when `inner` knows more about them. */
const covers = (outer: MapDisplay, inner: MapDisplay) =>
  placesOf(inner).every((p) =>
    placesOf(outer).some((q) => samePlace(p, q) && (outer.route !== undefined || !losesDetails(p, q))),
  );

/**
 * The one map a turn shows, or none when it found no place. A model often searches twice, or searches and then asks
 * for a route, and a map for each stacked drawings of nearly the same streets over the answer. The newest is the one
 * the answer is about, unless it only repeats places an earlier map has with more beside them (a route's stop looked
 * up afterwards, "where am I" after "cafés near me"). A map of nothing but where the owner is gives way to any other.
 */
export function turnMap(steps: Step[]): TurnMap | undefined {
  const found = steps.flatMap((step) =>
    step.kind === 'tool' && step.state === 'done' && step.map ? [{ id: step.id, map: step.map }] : [],
  );
  const own = found.filter(({ map }, i) => {
    if (map.route) return true;
    const more = (other: MapDisplay, j: number) => j > i || other.route !== undefined || !covers(map, other);
    return !found.some((other, j) => j !== i && covers(other.map, map) && more(other.map, j));
  });
  return own.findLast(({ map }) => map.points.length > 0) ?? own.at(-1);
}

/** A forecast one weather call fetched, keyed by its row like a map. */
export interface TurnWeather {
  id: string;
  weather: WeatherDisplay;
}

/**
 * The weather cards a turn shows, one per finished weather call, in the order the calls returned. Like
 * the map (turnMap), the card is part of the answer, and a closed fold would hide it. A failed or running call has none.
 */
export function turnWeathers(steps: Step[]): TurnWeather[] {
  return steps.flatMap((step) =>
    step.kind === 'tool' && step.state === 'done' && step.weather ? [{ id: step.id, weather: step.weather }] : [],
  );
}

/** What one call did for the owner, by the id of its row in `effects`, keyed by the call's row like a map. */
export interface TurnEffect {
  id: string;
  effect: number;
}

/**
 * The acts a turn's calls did for the owner, in the order the calls returned: each has a line of its own with what came
 * of it and its Undo, which a closed fold must not hide. Failed ones too, since their row says why. A running call has
 * none yet.
 */
export function turnEffects(steps: Step[]): TurnEffect[] {
  return steps.flatMap((step) =>
    step.kind === 'tool' && step.state !== 'running' && step.effect !== undefined
      ? [{ id: step.id, effect: step.effect }]
      : [],
  );
}

/** The prices or the company one finance call fetched, keyed by its row like a map. */
export interface TurnFinance {
  id: string;
  finance: FinanceDisplay;
}

/** The finance cards a turn shows, one per finished `quote` or `company` call, in the order they returned, as turnWeathers. */
export function turnFinances(steps: Step[]): TurnFinance[] {
  return steps.flatMap((step) =>
    step.kind === 'tool' && step.state === 'done' && step.finance ? [{ id: step.id, finance: step.finance }] : [],
  );
}

/**
 * The display cards a turn shows, from every one of its finished calls: those that are part of the answer
 * (cardPlacement), with its pages in one card and calculations that follow one another in one (mergeCards). A card
 * that belongs to the work (a search's matches, a command's output) stays in its tool row. Given the whole turn, since
 * an aside or an approval can part it into groups; the caller draws each card after the call whose id it has. Calls
 * run side by side, so a card that merges takes the id of the first call that is part of it or, still running, may
 * yet be: were it to change when that call ends, the card would jump and be drawn anew.
 */
export function turnCards(steps: Step[]): MergedCard[] {
  const cards = steps.flatMap((step) =>
    step.kind === 'tool' && step.state === 'done' && step.card && cardPlacement(step.card, step.name) === 'answer'
      ? [{ id: step.id, card: step.card }]
      : [],
  );
  const taken = new Set(cards.map((card) => card.id));
  return mergeCards(cards).map(({ id, card }) => ({ id: firstCallOf(id, card.kind, steps, taken), card }));
}

/**
 * The first call of a merged card that has `id` so far: a call of the same tool still running before it. Pages merge
 * across the whole turn; sums only with their neighbours, so no further back than another card (`taken`).
 */
function firstCallOf(id: string, kind: MergedCard['card']['kind'], steps: Step[], taken: ReadonlySet<string>): string {
  if (kind !== 'page' && kind !== 'pages' && kind !== 'calc') return id;
  const at = steps.findIndex((step) => step.id === id);
  const before = steps.slice(0, at);
  const reach = kind === 'calc' ? before.slice(before.findLastIndex((step) => taken.has(step.id)) + 1) : before;
  const own = steps[at];
  const first = reach.find(
    (step) => step.kind === 'tool' && step.state === 'running' && own.kind === 'tool' && step.name === own.name,
  );
  return first?.id ?? id;
}

/** A picture a tool showed: where it was saved and its type. Taken from the block, as the page imports no tool code. */
export type ShownImage = NonNullable<Extract<Block, { kind: 'tool' }>['shownImages']>[number];

/** The pictures one tool call showed, keyed by its row like a map. */
export interface TurnImage {
  id: string;
  images: ShownImage[];
}

/**
 * The pictures a folded turn shows after its activity line, in the order the tools returned them. Like
 * the map (turnMap), a picture is part of the answer, and a closed fold would hide it. Only finished calls count. A path
 * already shown by an earlier call is left out, so a tool that lists the same file again does not draw it twice.
 */
export function turnImages(steps: Step[]): TurnImage[] {
  const seen = new Set<string>();
  return steps.flatMap((step) => {
    if (step.kind !== 'tool' || step.state !== 'done' || !step.shownImages) return [];
    const images = step.shownImages.filter((image) => !seen.has(image.path) && seen.add(image.path));
    return images.length ? [{ id: step.id, images }] : [];
  });
}
