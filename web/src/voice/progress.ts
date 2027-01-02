/**
 * What quail says in Talk while it works on an answer, and when: a word as the message goes, one as a tool starts, and
 * one now and then while it thinks. Pure, as talkStep is: the time comes in with each event, so the tests need neither
 * a voice nor a clock. ProgressVoice runs it. A phrase never has a tool's arguments in it, which can be private or long.
 */

/** Said as soon as the owner's words are sent. */
export const ACKNOWLEDGEMENTS: readonly string[] = ['Let me see.', 'One moment.', 'Let me think.'];

/** Said when nothing was heard for a while and no tool runs. */
export const THINKING_PHRASES: readonly string[] = [
  "I'm thinking about the best option.",
  'Still working on it.',
  "I'm putting it together.",
  'Bear with me a little longer.',
  "I'm still on it.",
];

/** Said when nothing was heard for a while and a tool runs: true of any work, as quail is then not thinking. */
export const WORKING_PHRASES: readonly string[] = [
  'Still working on it.',
  'This is taking a little longer.',
  "I'm still on it.",
  'Bear with me a little longer.',
];

/** Said for a tool with no words of its own here, such as an MCP server's: its name would mean little aloud. */
export const ANY_TOOL_PHRASE = "I'm using one of my tools.";

/** What is said as each tool starts. They hold for everything a tool does: saving a note as well as finding one. */
export const TOOL_PHRASES: ReadonlyMap<string, string> = new Map([
  ['location', "I'm trying to find that place."],
  ['places', "I'm looking for places."],
  ['route', "I'm working out the route."],
  ['weather', "I'm checking the weather."],
  ['web_search', "I'm searching the web."],
  ['fetch_url', "I'm reading a page."],
  ['browser', "I'm using the browser."],
  ['now', "I'm checking the time."],
  ['calculate', "I'm doing the math."],
  ['graph', "I'm drawing a graph."],
  ['quote', "I'm checking the prices."],
  ['company', "I'm looking up the company."],
  ['money', "I'm going through your money page."],
  ['memory', "I'm going through what I remember."],
  ['notes', "I'm going through your notes."],
  ['todos', "I'm going through your to-do list."],
  ['reminders', "I'm going through your reminders and calendar."],
  ['assistant', "I'm checking on the assistant's work."],
  ['ask_expert', "I'm asking the expert."],
  ['read_file', "I'm reading a file."],
  ['list_dir', "I'm looking through a folder."],
  ['grep', "I'm searching the files."],
  ['code_nav', "I'm looking through the code."],
  ['api_docs', "I'm reading the documentation."],
  ['edit_file', "I'm editing a file."],
  ['write_file', "I'm writing a file."],
  ['run_command', "I'm running a command."],
  ['jobs', "I'm checking on the background jobs."],
  ['check', "I'm checking the work."],
  ['plan', "I'm planning the steps."],
  ['screen', "I'm using the screen."],
  ['generate_image', "I'm making a picture."],
  ['mockup', "I'm drawing a mockup."],
  ['view3d', "I'm working on the 3D model."],
  ['skill', "I'm reading how to do that."],
  ['tool_search', "I'm finding the right tool."],
]);

/** Tools that only put a card in front of the owner. Talk pauses for the card, which would cut a phrase off at once. */
export const UNSAID_TOOLS: ReadonlySet<string> = new Set(['ask_user', 'exit_plan']);

/** Every phrase, in the order they are made ahead: the ones most likely to be needed soon come first. */
export const ALL_PHRASES: readonly string[] = [
  ...new Set([...ACKNOWLEDGEMENTS, ...THINKING_PHRASES, ...WORKING_PHRASES, ...TOOL_PHRASES.values(), ANY_TOOL_PHRASE]),
];

/** How long nothing is heard before quail says it is still at it. Each one after it waits twice as long, up to the most. */
export const FIRST_QUIET_MS = 6000;
export const LONGEST_QUIET_MS = 24_000;
/** The least time between the end of one phrase and the start of the next. */
export const PHRASE_GAP_MS = 4000;
/** The same after an acknowledgement, which says so little that the first tool should soon follow it. */
export const ACKNOWLEDGED_GAP_MS = 1500;

export interface ProgressState {
  /** Quail is thinking about an answer in Talk: the only time a phrase may be said. */
  thinking: boolean;
  /** The owner pressed Escape: no more phrases until their next message. */
  silenced: boolean;
  /** A phrase is being said, or made to be said. */
  saying: boolean;
  /** The names of the tools that run now, by call. */
  running: ReadonlyMap<string, string>;
  /** The calls that started when nothing could be said and still run, oldest first: only the newest is announced. */
  held: readonly string[];
  /** Since when nothing was heard: the end of the last phrase, or when quail began to think. */
  quietSince: number;
  /** When the last phrase ended, and the least time from then to the next. */
  endedAt: number;
  gap: number;
  /** How long nothing is heard before quail says it is still at it. */
  wait: number;
  /** The tool a phrase was last said for in this turn. */
  lastTool?: string;
  lastPhrase?: string;
  /** How many acknowledgements and phrases after a silence were said, so the next one differs, from turn to turn too. */
  acknowledged: number;
  thought: number;
}

export type ProgressEvent =
  /** A turn to report on. `acknowledge`: the owner's words have just been sent, and not merely Talk turned on. */
  | { type: 'begin'; acknowledge: boolean; now: number }
  /** Quail no longer thinks: the answer came, an approval waits, or Talk is off. */
  | { type: 'pause'; now: number }
  /** The approval was answered, and the same turn goes on. */
  | { type: 'resume'; now: number }
  /** The calls that have just started, and all that run now with the names of their tools. */
  | { type: 'tools'; started: readonly string[]; running: ReadonlyMap<string, string>; now: number }
  /** The phrase is over: said, cut off, or never made. */
  | { type: 'ended'; now: number }
  /** Escape. */
  | { type: 'silence' }
  | { type: 'tick'; now: number };

export const PROGRESS_IDLE: ProgressState = {
  thinking: false,
  silenced: false,
  saying: false,
  running: new Map(),
  held: [],
  quietSince: 0,
  endedAt: Number.NEGATIVE_INFINITY,
  gap: PHRASE_GAP_MS,
  wait: FIRST_QUIET_MS,
  acknowledged: 0,
  thought: 0,
};

/** One step: the state and an event in, the next state and the phrase to say now, if any, out. */
export function progressStep(s: ProgressState, event: ProgressEvent): { state: ProgressState; say?: string } {
  switch (event.type) {
    case 'begin': {
      const state: ProgressState = {
        ...s,
        thinking: true,
        silenced: false,
        saying: false,
        held: [],
        quietSince: event.now,
        wait: FIRST_QUIET_MS,
        lastTool: undefined,
      };
      if (!event.acknowledge) return { state };
      const acknowledged = { ...state, acknowledged: s.acknowledged + 1 };
      return say(acknowledged, nextOf(ACKNOWLEDGEMENTS, s.acknowledged, s), ACKNOWLEDGED_GAP_MS);
    }
    case 'pause':
      // A phrase that was being said has just been cut off, or ends under the answer that waits for it.
      return { state: { ...s, thinking: false, saying: false, held: [], endedAt: s.saying ? event.now : s.endedAt } };
    case 'resume':
      return { state: { ...s, thinking: true, quietSince: event.now } };
    case 'tools':
      return announceTool(withTools(s, event), event.now);
    case 'ended':
      return { state: { ...s, saying: false, quietSince: event.now, endedAt: event.now } };
    case 'silence':
      return { state: { ...s, silenced: true, saying: false, held: [] } };
    case 'tick': {
      const due = nextDueAt(s);
      if (due === undefined || event.now < due) return { state: s };
      if (heldNews(s) !== undefined) return announceTool(s, event.now);
      const wait = Math.min(s.wait * 2, LONGEST_QUIET_MS);
      const phrases = s.running.size > 0 ? WORKING_PHRASES : THINKING_PHRASES;
      return say({ ...s, wait, thought: s.thought + 1 }, nextOf(phrases, s.thought, s));
    }
  }
}

/** When the next phrase is due, if nothing happens before; undefined while none can be. */
export function nextDueAt(s: ProgressState): number | undefined {
  if (!mayFollow(s)) return undefined;
  const gapEnds = s.endedAt + s.gap;
  return heldNews(s) === undefined ? Math.max(s.quietSince + s.wait, gapEnds) : gapEnds;
}

/** Whether a phrase may be said in this turn once the gap after the last has passed. */
const mayFollow = (s: ProgressState): boolean => s.thinking && !s.silenced && !s.saying;

/** The state with the tools that run now. What starts is held, and a held call that has ended is let go of. */
function withTools(s: ProgressState, { started, running }: Extract<ProgressEvent, { type: 'tools' }>): ProgressState {
  const held = s.thinking && !s.silenced ? [...s.held, ...started].filter((call) => running.has(call)) : [];
  return { ...s, running, held };
}

/** Says the phrase of the newest held call once the gap has passed, and lets go of the others: never a backlog. */
function announceTool(s: ProgressState, now: number): { state: ProgressState; say?: string } {
  if (!mayFollow(s) || now < s.endedAt + s.gap) return { state: s };
  const tool = heldNews(s);
  return tool === undefined ? { state: { ...s, held: [] } } : say({ ...s, lastTool: tool }, toolPhrase(tool));
}

/** The tool of the newest held call, passing over what would only repeat the last phrase or is never announced. */
function heldNews(s: ProgressState): string | undefined {
  const names = s.held.map((call) => s.running.get(call) ?? '');
  return names.findLast((name) => name !== s.lastTool && toolPhrase(name) !== s.lastPhrase && !UNSAID_TOOLS.has(name));
}

const toolPhrase = (name: string): string => TOOL_PHRASES.get(name) ?? ANY_TOOL_PHRASE;

const say = (state: ProgressState, phrase: string, gap = PHRASE_GAP_MS) => ({
  state: { ...state, saying: true, held: [], lastPhrase: phrase, gap },
  say: phrase,
});

/** The phrase whose turn it is, or the one after when that was the last thing said. */
function nextOf(phrases: readonly string[], said: number, { lastPhrase }: ProgressState): string {
  const next = phrases[said % phrases.length];
  return next === lastPhrase ? phrases[(said + 1) % phrases.length] : next;
}

/** A tool call as the page has it, the part this reads. */
interface ToolCall {
  kind: string;
  turnId?: string;
  callId?: string;
  name?: string;
  state?: string;
}

/**
 * The names of the calls that run now in the latest turn, by a key that stays the same when the transcript is sent
 * again. The name is in the key because a local server may number the calls of each step from 0.
 */
export function runningTools(blocks: readonly ToolCall[]): Map<string, string> {
  const turn = blocks.at(-1)?.turnId;
  const running = blocks.filter((b) => b.kind === 'tool' && b.state === 'running' && b.turnId === turn);
  return new Map(running.map((b) => [`${b.turnId}:${b.callId}:${b.name}`, b.name ?? '']));
}
