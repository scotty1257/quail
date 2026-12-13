import type { Block } from '../../src/interaction/blocks';

/**
 * What a turn does on the way to its answer: a thought, a tool call, or words said before a tool call ("Let me
 * look.").
 */
export type Step = Extract<Block, { kind: 'thinking' | 'tool' | 'assistant' }>;

/**
 * One turn's steps, folded into a single line of the transcript. `id` comes from the first step, so the line is the
 * same row as the turn grows and stays open if the owner opened it.
 */
export interface Activity {
  kind: 'activity';
  id: string;
  turnId: string;
  steps: Step[];
  /** The turn is the newest in the transcript: only its line can be running. */
  latest: boolean;
  /** Words that are shown follow the last step: the answer has started to arrive. */
  answered: boolean;
}

/**
 * Whether a conversation in this mode folds each turn's steps into one line. Chat and ask are for reading the
 * answer; in code and work the steps are the work, so every one is shown.
 */
export function foldsActivity(mode: string): boolean {
  return mode === 'chat' || mode === 'ask';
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

const hasWords = (block: Block): boolean => block.kind === 'assistant' && block.text.trim() !== '';

/**
 * Whether a block is a step on the way to the answer. Thoughts and tool calls always are. A reply is one when it
 * led to a tool call: it says so itself (a live reply lists its calls), or a tool call follows it in the turn (a
 * conversation reopened from its save has no lists, only the order). Words nothing follows are the answer, or what
 * quail had said when it was interrupted, and are shown.
 */
function isStep(block: Block, index: number, lastTool: number): block is Step {
  if (block.kind === 'thinking' || block.kind === 'tool') return true;
  return block.kind === 'assistant' && (block.toolCalls.length > 0 || index < lastTool);
}

/**
 * The transcript with each turn's steps folded into one activity line, placed where the turn's first step was.
 * Everything else keeps its place: the owner's message, the answer, and the rows that are never folded (an approval
 * card, a notice, the plan, compaction, an escalation). A turn with no steps is returned as it is.
 */
export function foldActivity(blocks: Block[]): (Block | Activity)[] {
  const all = turns(blocks);
  return all.flatMap((turn, t) => {
    const lastTool = turn.findLastIndex((b) => b.kind === 'tool');
    const steps = turn.filter((b, i): b is Step => isStep(b, i, lastTool));
    if (steps.length === 0) return turn;
    const lastStep = turn.lastIndexOf(steps[steps.length - 1]);
    const activity: Activity = {
      kind: 'activity',
      id: `activity:${steps[0].id}`,
      turnId: steps[0].turnId,
      steps,
      latest: t === all.length - 1,
      answered: turn.slice(lastStep + 1).some(hasWords),
    };
    const rows: (Block | Activity)[] = [];
    for (const block of turn) {
      if (block === steps[0]) rows.push(activity);
      else if (!steps.includes(block as Step)) rows.push(block);
    }
    return rows;
  });
}

type ToolStep = Extract<Step, { kind: 'tool' }>;
const isTool = (step: Step): step is ToolStep => step.kind === 'tool';

/**
 * Whether an activity line is running: a turn is live, the line is that turn's, and the answer has not started. A
 * step that waits for an approval keeps it running, since the card is drawn after the line and nothing has been
 * answered. Once it is not running the line reads as a summary.
 */
export function activityIsRunning(activity: Activity, live: boolean): boolean {
  return live && activity.latest && !activity.answered;
}

/**
 * What the line names while it runs: the tool at work, or "Thinking…" while a thought streams and between steps,
 * when the model is deciding what to do next.
 */
export function currentStep(steps: Step[]): string {
  const running = steps.find((s): s is ToolStep => isTool(s) && s.state === 'running');
  if (!running) return 'Thinking…';
  const given = running.label.trim();
  if (running.name === 'web_search') return given ? `Searching the web: ${given}` : 'Searching the web';
  if (running.name === 'fetch_url') return given ? `Reading ${given}` : 'Reading a page';
  return given ? `Using ${running.name}: ${given}` : `Using ${running.name}`;
}

const times = (n: number): string => (n === 1 ? '' : ` ${n} times`);

/** What the tools did, most telling first: searches, pages read, then the other tools by name. */
function deeds(tools: ToolStep[]): string[] {
  const searches = tools.filter((t) => t.name === 'web_search').length;
  const pages = tools.filter((t) => t.name === 'fetch_url').length;
  const others = new Map<string, number>();
  for (const t of tools) {
    if (t.name !== 'web_search' && t.name !== 'fetch_url') others.set(t.name, (others.get(t.name) ?? 0) + 1);
  }
  const out: string[] = [];
  if (searches > 0) out.push(`searched the web${times(searches)}`);
  if (pages > 0) out.push(`read ${pages} ${pages === 1 ? 'page' : 'pages'}`);
  // More than two other kinds would not fit the line, so they are counted.
  if (others.size > 2) out.push(`used ${others.size} ${out.length > 0 ? 'other ' : ''}tools`);
  else for (const [name, n] of others) out.push(`used ${name}${times(n)}`);
  return out;
}

/**
 * What went wrong among the steps, in the engine's own terms: a declined approval ends its tool call with the
 * summary "declined", and one stopped before it ran with "interrupted". A step still marked running in a line that
 * is no longer running was cut off with its turn.
 */
function trouble(tools: ToolStep[]): string | undefined {
  const failed = tools.filter((t) => t.state === 'error' && t.summary !== 'declined' && t.summary !== 'interrupted');
  const declined = tools.filter((t) => t.state === 'error' && t.summary === 'declined');
  const stopped = tools.filter((t) => t.state === 'running' || (t.state === 'error' && t.summary === 'interrupted'));
  const steps = (n: number, what: string): string => (n === 0 ? '' : `${n} ${n === 1 ? 'step' : 'steps'} ${what}`);
  const parts = [
    steps(failed.length, 'failed'),
    steps(declined.length, 'declined'),
    steps(stopped.length, 'stopped'),
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(', ') : undefined;
}

/**
 * The line's words once the turn has its answer: what the steps did ("Searched the web 3 times, read 2 pages"), or
 * "Thought for a moment" when no tool was called. Only a step that finished counts as done: a page that failed to
 * load or was declined was not read. `trouble` says what failed, was declined or was stopped, so the line shows it
 * without being opened; `text` is empty when that is all there is to say.
 */
export function activitySummary(steps: Step[]): { text: string; trouble?: string } {
  const tools = steps.filter(isTool);
  if (tools.length === 0) return { text: 'Thought for a moment' };
  const said = deeds(tools.filter((t) => t.state === 'done')).join(', ');
  const text = said === '' ? '' : said[0].toUpperCase() + said.slice(1);
  const wrong = trouble(tools);
  return wrong === undefined ? { text } : { text, trouble: wrong };
}
