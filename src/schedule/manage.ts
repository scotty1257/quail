import { homedir } from 'node:os';
import { type Config, routeModel } from '../config';
import { storedKey } from '../config/credentials';
import { hostedModel, keyVariable, providerNamed } from '../llm/providers';
import { addSchedule, deleteSchedule, scheduleById } from '../store/schedules';
import { searchProvider } from '../tools/web';
import { wholeNumber } from '../util/number';
import { isRunning, logPath, makeLog, removeFiles } from './files';
import {
  agentLabel,
  agentNumbers,
  agentPath,
  installAgent,
  type Launchd,
  macLaunchd,
  readAgent,
  removeAgent,
  startAgent,
} from './launchd';
import { agentPlist } from './plist';
import { quailProgram, scheduleEnv } from './program';
import { agentProblem, isOurs, type ScheduleRow, scheduleRows, shownTime } from './state';
import {
  type AddForm,
  calendarIntervals,
  type FieldRefusals,
  nextRun,
  readAdd,
  readForm,
  type Timing,
  WHEN_EXAMPLES,
} from './when';

/**
 * What the owner does with schedules: `quail schedule` in a terminal, `/schedule` in a conversation, and the settings
 * page of the desktop app. Never the model: it has no tool for this, and a command of its that runs `quail schedule`
 * asks (src/tools/installs.ts).
 */

/** The parts of the Mac a schedule is made with, which a test replaces. */
export interface Parts {
  launchd: Launchd;
  program: () => string[];
}

export const thisMac = (): Parts => ({ launchd: macLaunchd(), program: () => quailProgram() });

/** Where they typed it, and what it works on. */
export interface Typed extends Parts {
  /** The words that lead there, for a sentence that says what to type. */
  command: 'quail schedule' | '/schedule';
}

export const typedAs = (command: Typed['command']): Typed => ({ command, ...thisMac() });

/** The words that differ by where a sentence is read: where a command is typed, or beside a row and its buttons. */
interface Words {
  /** What it calls a schedule, in the middle of a sentence. */
  name: (id: number) => string;
  unknown: (id: number) => string;
  notMade: string;
  /** Without a capital, as it also stands after a colon. */
  remove: (id: number) => string;
  tryIt: (id: number) => string;
  /** What says how a run went, as a sentence starts with it. */
  list: string;
  /** What has a key that a run doesn't get. */
  keyHolder: string;
}

const commandWords = (command: Typed['command']): Words => ({
  name: (id) => `schedule ${id}`,
  unknown: (id) => `There is no schedule ${id}. ${command} lists them.`,
  notMade: 'The schedule was not made.',
  remove: (id) => `remove it with ${command} rm ${id}`,
  tryIt: (id) => `Try it now with ${command} run ${id}`,
  list: command,
  keyHolder: 'only your shell has',
});

/** The page shows no numbers: its row has the question itself. */
const PAGE_WORDS: Words = {
  name: () => 'the question',
  unknown: () => 'The question is not in the list any more.',
  notMade: 'The question was not added.',
  remove: () => 'remove it',
  tryIt: () => 'Press Run now to try it',
  list: 'The list',
  // The app gives its engine the keys in the Keychain, and launchd starts a run without the app.
  keyHolder: 'only your Keychain or your shell has',
};

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** What a schedule is made with, and the words for where it was asked. */
interface Asked extends Parts {
  words: Words;
}

/** What came of an action, in a sentence. */
export interface Said {
  ok: boolean;
  text: string;
  /** Refused because there is no such schedule, so a list that still shows it is out of date. */
  gone?: true;
}

/** What came of a run: when it was started, `started` is when the one before it was, to tell the two apart by. */
export type SaidOfRun = Said & { started?: number };

/** What came of it: a sentence, or the list. */
export type Outcome = Said | { rows: ScheduleRow[] };

const refused = (text: string): Said => ({ ok: false, text });
const isGone = (text: string): Said => ({ ok: false, gone: true, text });
const done = (text: string): Said => ({ ok: true, text });

/** Adds what the settings page's form holds, or says beside each field what is wrong with it. */
export function addFromPage(form: AddForm, config: Config, mac: Parts): Said | { refused: FieldRefusals } {
  const read = readForm(form);
  return 'refused' in read ? read : add(read, config, { ...mac, words: PAGE_WORDS });
}

/** The page's Run now. */
export const runFromPage = (id: number, config: Config, mac: Parts): SaidOfRun =>
  runNow(id, config, { ...mac, words: PAGE_WORDS });

/** The page's Remove. */
export const removeFromPage = (id: number, mac: Parts): Said => remove(id, { ...mac, words: PAGE_WORDS });

/** Why there are no schedules on this computer; undefined on a Mac. */
export const noSchedulesHere = (platform = process.platform): string | undefined =>
  platform === 'darwin' ? undefined : 'Schedules run on a Mac: launchd starts them, and this computer has none.';

/** Does what the words after `schedule` say; with none, or `list`, lists them. */
export function manageSchedules(words: readonly string[], config: Config, typed: Typed): Outcome {
  // `/schedule` comes with everything after it in one piece, a prompt with its own spaces and lines among it.
  const [first = '', ...rest] = words;
  const [, action, inPiece] = /^(\S*)\s*([\s\S]*)$/.exec(first) ?? [];
  const after = [...(inPiece ? [inPiece] : []), ...rest];
  const asked: Asked = { ...typed, words: commandWords(typed.command) };
  switch (action.toLowerCase()) {
    case '':
    case 'list':
      return after.length ? refused(usage(typed)) : { rows: scheduleRows(typed.launchd) };
    case 'add':
      return addTyped(after, config, asked);
    case 'run':
      return withNumber(after, typed, (id) => runNow(id, config, asked));
    case 'rm':
      return withNumber(after, typed, (id) => remove(id, asked));
    default:
      return refused(usage(typed));
  }
}

const usage = ({ command }: Typed) =>
  [
    `Use ${command} for the list, ${command} add "weekdays 8:00" "What is due today?" for a new one,`,
    `and ${command} run or ${command} rm with a number from the list. When: ${WHEN_EXAMPLES.join(', ')}.`,
  ].join(' ');

function withNumber(words: readonly string[], typed: Typed, act: (id: number) => Outcome): Outcome {
  const id = words.length === 1 ? wholeNumber(words[0].replace(/^#/, ''), 1) : undefined;
  return id === undefined ? refused(`Give one number from the list. ${typed.command} shows it.`) : act(id);
}

function addTyped(line: readonly string[], config: Config, asked: Asked): Said {
  const read = readAdd(line);
  return 'refused' in read ? refused(read.refused) : add(read, config, asked);
}

/** The whole schedule or nothing of it: whatever fails takes back what went before, as far as it can. */
function add({ timing, prompt }: { timing: Timing; prompt: string }, config: Config, asked: Asked): Said {
  const { launchd, words } = asked;
  let id: number | undefined;
  try {
    const program = asked.program();
    id = addSchedule({ timing: timing.text, prompt, above: Math.max(0, ...agentNumbers(launchd)) });
    makeLog(id);
    installAgent(launchd, id, plistFor(id, timing, program));
  } catch (e) {
    const left = id === undefined ? [] : takeBack(id, asked);
    return refused([`${words.notMade} ${(e as Error).message}`, ...left].join(' '));
  }
  const next = shownTime(nextRun(timing, new Date()));
  const lines = [
    `${capital(words.name(id))} runs ${timing.text}, next ${next}.`,
    'Each run answers in a new conversation. It can look things up, and changes nothing.',
    `${words.tryIt(id)}: macOS may ask whether node may use Calendar, Reminders or a folder, and at its time you may not be there to answer.`,
    ...keysNotHad(config, words),
  ];
  return done(lines.join(' '));
}

/** Removes what there is of a schedule that could not be made. Returns a sentence for each part that stays. */
function takeBack(id: number, { launchd, words }: Asked): string[] {
  const steps: [undo: () => unknown, stays: string][] = [
    [() => deleteSchedule(id), `It is still in the list: ${words.remove(id)}.`],
    [() => removeFiles(id), `Its log is still there: delete ${logPath(id)}.`],
    // installAgent has tried to already.
    [
      () => readAgent(launchd, id) !== undefined && removeAgent(launchd, id),
      `Its file is still there: delete ${agentPath(launchd, id)}.`,
    ],
  ];
  return steps.flatMap(([undo, stays]) => {
    try {
      undo();
      return [];
    } catch {
      return [stays];
    }
  });
}

const plistFor = (id: number, timing: Timing, program: string[]) =>
  agentPlist({
    label: agentLabel(id),
    program: [...program, 'schedule', 'fire', String(id)],
    env: scheduleEnv(program),
    folder: homedir(),
    log: logPath(id),
    intervals: calendarIntervals(timing),
  });

/**
 * Removes one, whatever is left of it. The row goes first: a run that is going on sees that its schedule is gone and
 * says nothing, and an agent that stays behind for any reason removes itself at its next run.
 */
function remove(id: number, { launchd, words }: Asked): Said {
  const known = deleteSchedule(id);
  const ours = isOurs(launchd, id);
  if (!known && !ours) return isGone(words.unknown(id));
  if (ours || readAgent(launchd, id) === undefined) removeAgent(launchd, id);
  removeFiles(id);
  return done(`${capital(words.name(id))} is removed. The conversations it made are still in your list.`);
}

/** Has launchd start one now, so that it runs just as it will at its time. */
function runNow(id: number, config: Config, { launchd, words }: Asked): SaidOfRun {
  // Read before anything is started: a run that begins from here on is a new one.
  const schedule = scheduleById(id);
  if (!schedule) return isGone(words.unknown(id));
  const name = words.name(id);
  if (isRunning(id)) return refused(`${capital(name)} is running already.`);
  const again = `${capital(words.remove(id))} and add it again.`;
  const problem = agentProblem(launchd, id);
  if (problem) return refused(`${capital(name)} can't run: ${problem}. ${again}`);
  const failure = startAgent(launchd, id);
  if (failure) return refused(`macOS would not start ${name} (${failure}). ${again}`);
  const later = config.ui.notify ? 'A notification says when it has answered.' : `${words.list} says how it went.`;
  const { started } = schedule;
  return { ...done(`${capital(name)} has started. ${later}`), ...(started === null ? {} : { started }) };
}

/** The variable each search provider's key is in. */
const SEARCH_KEYS: Partial<Record<string, string>> = {
  tinyfish: 'TINYFISH_API_KEY',
  ollama: 'OLLAMA_API_KEY',
  brave: 'BRAVE_API_KEY',
  firecrawl: 'FIRECRAWL_API_KEY',
};

/** What a run will miss: launchd doesn't read the shell's files, so a key kept only there isn't found. */
const keysNotHad = (config: Config, { keyHolder }: Words): string[] => {
  const wontHave = (variable: string) => `It won't have ${variable}, which ${keyHolder}`;
  return [modelKeyNotHad(config, wontHave), searchKeyNotHad(config, wontHave)].filter((line) => line !== undefined);
};

/** Says that a run won't have a key, for the rest of the sentence to say what to do. */
type WontHave = (variable: string) => string;

function modelKeyNotHad(config: Config, wontHave: WontHave): string | undefined {
  const hosted = hostedModel(routeModel(config, config.models.chat))?.provider;
  const provider = hosted === undefined ? undefined : providerNamed(hosted);
  if (!hosted || !provider || provider.apiKey || storedKey(hosted)) return undefined;
  const variable = keyVariable(provider);
  if (!variable || !process.env[variable]) return undefined;
  return `${wontHave(variable)}: save a key for it with \`quail setup ${hosted}\`.`;
}

/** TinyFish's key is the only one for a web search that quail can save. */
function searchKeyNotHad(config: Config, wontHave: WontHave): string | undefined {
  const provider = searchProvider(config);
  const variable = SEARCH_KEYS[provider ?? ''];
  if (!variable || !process.env[variable]) return undefined;
  const isSaved = !!storedKey('tinyfish');
  if (provider === 'tinyfish')
    return isSaved ? undefined : `${wontHave(variable)}: save a key for it with \`quail setup tinyfish\`.`;
  if (config.web.provider === 'auto')
    return `${wontHave(variable)}, so it searches the web with another provider. A key saved with \`quail setup tinyfish\` is used here and there.`;
  const save = isSaved ? '' : 'save a key with `quail setup tinyfish` and ';
  return `${wontHave(variable)}, so it can't search the web. To change that, ${save}run \`quail config set web.provider auto\`.`;
}
