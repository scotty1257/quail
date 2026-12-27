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
import { calendarIntervals, nextRun, readAdd, type Timing, WHEN_EXAMPLES } from './when';

/**
 * What the owner does with schedules: `quail schedule` in a terminal and `/schedule` in a conversation. Never the
 * model: it has no tool for this, and a command of its that runs `quail schedule` asks (src/tools/installs.ts).
 */

/** Where they typed it, and what it works on. Tests replace the last two. */
export interface Typed {
  /** The words that lead there, for a sentence that says what to type. */
  command: 'quail schedule' | '/schedule';
  launchd: Launchd;
  program: () => string[];
}

export const typedAs = (command: Typed['command']): Typed => ({
  command,
  launchd: macLaunchd(),
  program: () => quailProgram(),
});

/** What came of it: a sentence, or the list. */
export type Outcome = { ok: boolean; text: string } | { rows: ScheduleRow[] };

const refused = (text: string): Outcome => ({ ok: false, text });
const done = (text: string): Outcome => ({ ok: true, text });

/** Why there are no schedules on this computer; undefined on a Mac. */
export const noSchedulesHere = (platform = process.platform): string | undefined =>
  platform === 'darwin' ? undefined : 'Schedules run on a Mac: launchd starts them, and this computer has none.';

/** Does what the words after `schedule` say; with none, or `list`, lists them. */
export function manageSchedules(words: readonly string[], config: Config, typed: Typed): Outcome {
  // `/schedule` comes with everything after it in one piece, a prompt with its own spaces and lines among it.
  const [first = '', ...rest] = words;
  const [, action, inPiece] = /^(\S*)\s*([\s\S]*)$/.exec(first) ?? [];
  const after = [...(inPiece ? [inPiece] : []), ...rest];
  switch (action.toLowerCase()) {
    case '':
    case 'list':
      return after.length ? refused(usage(typed)) : { rows: scheduleRows(typed.launchd) };
    case 'add':
      return add(after, config, typed);
    case 'run':
      return withNumber(after, typed, (id) => runNow(id, config, typed));
    case 'rm':
      return withNumber(after, typed, (id) => remove(id, typed));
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

const unknown = (id: number, { command }: Typed) => refused(`There is no schedule ${id}. ${command} lists them.`);

/** The whole schedule or nothing of it: whatever fails takes back what went before, as far as it can. */
function add(words: readonly string[], config: Config, typed: Typed): Outcome {
  const read = readAdd(words);
  if ('refused' in read) return refused(read.refused);
  const { timing, prompt } = read;
  let id: number | undefined;
  try {
    const program = typed.program();
    id = addSchedule({ timing: timing.text, prompt, above: Math.max(0, ...agentNumbers(typed.launchd)) });
    makeLog(id);
    installAgent(typed.launchd, id, plistFor(id, timing, program));
  } catch (e) {
    const left = id === undefined ? [] : takeBack(id, typed);
    return refused([`The schedule was not made. ${(e as Error).message}`, ...left].join(' '));
  }
  const next = shownTime(nextRun(timing, new Date()));
  const lines = [
    `Schedule ${id} runs ${timing.text}, next ${next}.`,
    'Each run answers in a new conversation. It can look things up, and changes nothing.',
    `Try it now with ${typed.command} run ${id}: macOS may ask whether node may use Calendar, Reminders or a folder, and at its time you may not be there to answer.`,
    ...keysOnlyInShell(config),
  ];
  return done(lines.join(' '));
}

/** Removes what there is of a schedule that could not be made. Returns a sentence for each part that stays. */
function takeBack(id: number, { launchd, command }: Typed): string[] {
  const steps: [undo: () => unknown, stays: string][] = [
    [() => deleteSchedule(id), `It is still in the list: remove it with ${command} rm ${id}.`],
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
function remove(id: number, typed: Typed): Outcome {
  const known = deleteSchedule(id);
  const ours = isOurs(typed.launchd, id);
  if (!known && !ours) return unknown(id, typed);
  if (ours || readAgent(typed.launchd, id) === undefined) removeAgent(typed.launchd, id);
  removeFiles(id);
  return done(`Schedule ${id} is removed. The conversations it made are still in your list.`);
}

/** Has launchd start one now, so that it runs just as it will at its time. */
function runNow(id: number, config: Config, typed: Typed): Outcome {
  if (!scheduleById(id)) return unknown(id, typed);
  if (isRunning(id)) return refused(`Schedule ${id} is running already.`);
  const again = `Remove it with ${typed.command} rm ${id} and add it again.`;
  const problem = agentProblem(typed.launchd, id);
  if (problem) return refused(`Schedule ${id} can't run: ${problem}. ${again}`);
  const failure = startAgent(typed.launchd, id);
  if (failure) return refused(`macOS would not start schedule ${id} (${failure}). ${again}`);
  const later = config.ui.notify ? 'A notification says when it has answered.' : `${typed.command} says how it went.`;
  return done(`Schedule ${id} has started. ${later}`);
}

/** The variable each search provider's key is in. */
const SEARCH_KEYS: Partial<Record<string, string>> = {
  tinyfish: 'TINYFISH_API_KEY',
  ollama: 'OLLAMA_API_KEY',
  brave: 'BRAVE_API_KEY',
  firecrawl: 'FIRECRAWL_API_KEY',
};

/** What a run will miss: launchd doesn't read the shell's files, so a key kept only there isn't found. */
const keysOnlyInShell = (config: Config): string[] =>
  [modelKeyOnlyInShell(config), searchKeyOnlyInShell(config)].filter((line) => line !== undefined);

const wontHave = (variable: string) => `It won't have ${variable}, which only your shell has`;

function modelKeyOnlyInShell(config: Config): string | undefined {
  const hosted = hostedModel(routeModel(config, config.models.chat))?.provider;
  const provider = hosted === undefined ? undefined : providerNamed(hosted);
  if (!hosted || !provider || provider.apiKey || storedKey(hosted)) return undefined;
  const variable = keyVariable(provider);
  if (!variable || !process.env[variable]) return undefined;
  return `${wontHave(variable)}: save a key for it with \`quail setup ${hosted}\`.`;
}

/** TinyFish's key is the only one for a web search that quail can save. */
function searchKeyOnlyInShell(config: Config): string | undefined {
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
