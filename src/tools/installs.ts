/**
 * Commands that change the machine and not only the project (#527): programs installed for every project, and jobs that
 * run later without quail. Like classify.ts, which asks about them, this reads words and runs nothing.
 */

/** The values an option is given: the rest of its word, which `option` captures, or else the next word. */
export const valuesOf = (args: string[], option: RegExp): string[] =>
  args.flatMap((arg, i) => {
    const value = option.exec(arg)?.[1];
    return value === undefined ? [] : [value || (args[i + 1] ?? '')];
  });

/** The words that are neither options nor the value of one that `takesValue` matches. */
export const positionals = (args: string[], takesValue: RegExp): string[] =>
  args.filter((arg, i) => !arg.startsWith('-') && !takesValue.test(args[i - 1] ?? ''));

// ── installs ────────────────────────────────────────────────────────────────

/** How a program installs, updates or removes programs. */
interface Installer {
  /** Whether it does, by its words that are not options, and by all of them. */
  changes: (words: string[], args: string[]) => boolean;
  /** Whether it does so outside the project when no folder is named. Without this it always does. */
  widely?: (args: string[]) => boolean;
  /** The folders it is told to use instead. */
  folders?: (args: string[]) => string[];
  /** The variable in front of it that names one too: `GOBIN=out go install`. */
  inFront?: RegExp;
  /** The options with which it only says what it would do, or what is there. Without this they are ONLY_SAYS. */
  says?: RegExp;
}

/**
 * Where the subcommand stands when it is one of `names`, or -1. Options come before it, and any of them may have taken
 * the next word: `cargo --color always install x`.
 */
function subcommandAt(args: string[], names: RegExp): number {
  const at = args.findIndex((arg, i) => !/^[-+]/.test(arg) && (names.test(arg) || !/^-[^=]*$/.test(args[i - 1] ?? '')));
  return names.test(args[at] ?? '') ? at : -1;
}

const first = (names: RegExp) => (_: string[], args: string[]) => subcommandAt(args, names) !== -1;
const some = (names: RegExp) => (words: string[]) => words.some((word) => names.test(word));
const folder = (option: RegExp) => (args: string[]) => valuesOf(args, option);

const ADDS_OR_REMOVES =
  /^(?:i|in|ins|install|add|un|uninstall|unlink|rm|r|remove|up|update|upgrade|reinstall|ln|link|dedupe)$/;

/** `-g`, `--global`, `--global=true`, and npm's `--location=global`, which can be two words. */
const isGlobal = (args: string[]) =>
  args.some((arg) => {
    const [option, value] = arg.split('=', 2);
    return value !== 'false' && (option === '--global' || (/^-[A-Za-z]+$/.test(option) && option.includes('g')));
  }) || valuesOf(args, /^--location(?:=|$)(.*)$/).includes('global');

/** Subcommands whose other words are for what they run: `npm test -- -g add` looks for the tests about adding. */
const RUNS_A_SCRIPT = /^(?:run|run-script|test|t|start|exec|x|dlx)$/;

const nodePackages: Installer = {
  // `npm link` puts the package where the global ones are.
  changes: (words, args) =>
    !RUNS_A_SCRIPT.test(words[0]) &&
    (isGlobal(args) ? some(ADDS_OR_REMOVES)(words) : first(/^(?:link|ln)$/)(words, args)),
  folders: (args) => (isGlobal(args) ? valuesOf(args, /^--(?:prefix|global-dir)(?:=|$)(.*)$/) : []),
};

const yarn: Installer = {
  changes: (_, args) => {
    const at = subcommandAt(args, /^global$/);
    return at !== -1 && subcommandAt(args.slice(at + 1), ADDS_OR_REMOVES) !== -1;
  },
  says: /^--help$/, // it has no dry run
};

/** Without one of these options pip leaves the machine's own Python alone, or the packages go in an active venv. */
const SYSTEM_PYTHON = /^--(?:user|system|break-system-packages)$/;

const pythonPackages: Installer = {
  changes: some(/^(?:install|uninstall)$/),
  widely: (args) => args.some((a) => SYSTEM_PYTHON.test(a)),
  folders: folder(/^(?:-t|--(?:ta[a-z]*|prefix|root)(?:=|$))(.*)$/),
};

/** ONLY_SAYS for apt and dpkg, which have several names for a dry run. */
const SAYS_AS_APT = /^--(?:help|dry-run|simulate|just-print|recon|no-act)$/;

const systemPackages: Installer = {
  says: SAYS_AS_APT,
  changes: some(/^(?:install|reinstall|remove|purge|autoremove|upgrade|full-upgrade|dist-upgrade|add|del)$/),
};

/** The folder a build is staged in, by the name Makefiles, ninja, cmake and meson all know it by. */
const STAGED = /^DESTDIR=(.+)$/;

/** `make install` by a Makefile's usual variables: DESTDIR comes before whatever PREFIX says. */
function makeFolders(args: string[]): string[] {
  const staged = valuesOf(args, STAGED);
  return staged.length ? staged : valuesOf(args, /^(?:PREFIX|prefix)=(.+)$/);
}

const make: Installer = {
  changes: (words, args) => some(/^(?:un)?install(?:-strip)?$/)(words) && !args.some((a) => /^-[^-CfIoW]*n/.test(a)),
  folders: makeFolders,
  inFront: STAGED,
  says: /^--(?:help|dry-run|just-print|recon)$/,
};

/** Programs that install, by their names without a version (`pip3.12`). */
const INSTALLERS = new Map<string, Installer>([
  ['npm', nodePackages],
  ['pnpm', nodePackages],
  ['bun', nodePackages],
  ['yarn', yarn],
  ['corepack', { changes: first(/^(?:enable|disable)$/), folders: folder(/^--install-directory(?:=|$)(.*)$/) }],
  [
    'deno',
    {
      changes: (words, args) => isGlobal(args) && words[0] === 'install',
      folders: folder(/^--root(?:=|$)(.*)$/),
      says: /(?!)/, // none: after the script, `--help` is for the script
    },
  ],
  ['pip', pythonPackages],
  ['uv-pip', pythonPackages],
  ['uv-tool', { changes: first(/^(?:install|uninstall|upgrade)$/) }],
  [
    'pipx',
    { changes: first(/^(?:install|install-all|uninstall|uninstall-all|upgrade|upgrade-all|inject|reinstall)$/) },
  ],
  ['setup.py', { changes: some(/^(?:install|develop)$/), folders: folder(/^--(?:prefix|root|home)(?:=|$)(.*)$/) }],
  [
    'cargo',
    {
      changes: first(/^(?:install|uninstall)$/),
      folders: folder(/^--root(?:=|$)(.*)$/),
      says: /^--(?:help|dry-run|list)$/,
    },
  ],
  ['go', { changes: first(/^install$/), inFront: /^GOBIN=(.+)$/ }],
  [
    'gem',
    { changes: first(/^(?:install|uninstall|update|cleanup)$/), folders: folder(/^(?:-i|--install-dir(?:=|$))(.*)$/) },
  ],
  ['brew', { changes: first(/^(?:install|reinstall|uninstall|remove|rm|upgrade|link|unlink|cleanup|autoremove)$/) }],
  ...['apt', 'apt-get', 'apk', 'dnf', 'yum'].map((name): [string, Installer] => [name, systemPackages]),
  [
    'dpkg',
    {
      changes: (_, args) => args.some((a) => /^(?:-[irP]|--(?:install|remove|purge))$/.test(a)),
      says: SAYS_AS_APT,
    },
  ],
  ['make', make],
  ['gmake', make],
  ['ninja', make],
  [
    'cmake',
    {
      changes: (words, args) => args.includes('--install') || (args.includes('--build') && make.changes(words, [])),
      folders: folder(/^--prefix(?:=|$)(.*)$/),
      inFront: STAGED,
    },
  ],
  ['meson', { changes: first(/^install$/), folders: folder(/^--destdir(?:=|$)(.*)$/), inFront: STAGED }],
]);

/** Options with which an installer only says what it would do. An option that only another one has doesn't count. */
const ONLY_SAYS = /^--(?:help|dry-run)$/;

/** The name in INSTALLERS of what a command runs, and its arguments: `python3 -m pip install x` runs pip. */
function installerNamed([program = '', ...args]: string[]): [string, string[]] {
  const name = program.replace(/(?<![\d.])[\d.]+$/, '');
  const uv = name === 'uv' ? subcommandAt(args, /^(?:pip|tool)$/) : -1;
  if (uv !== -1) return [`uv-${args[uv]}`, args.slice(uv + 1)];
  if (name !== 'python') return [name, args];
  const module = args.indexOf('-m');
  if (module !== -1) return installerNamed(args.slice(module + 1));
  return args[0]?.endsWith('setup.py') ? ['setup.py', args.slice(1)] : ['', []];
}

/** npm takes its options from the environment too: `npm_config_global=true npm i x`. */
const GLOBAL_IN_FRONT = /^npm_config_(?:global=(?!false$).|location=global$)/i;

/**
 * The folders a command is told to install programs in, or undefined when it installs none, or only the project's.
 * The list is empty when no folder is named, as in `npm i -g x`: then the programs are the machine's. `before` holds
 * the words in front of the command too, where go is told its folder (`GOBIN=out go install`).
 */
export function installFolders(argv: string[], before: string[] = []): string[] | undefined {
  const [name, own] = installerNamed(argv);
  const installer = INSTALLERS.get(name);
  const isGlobalInFront = installer === nodePackages && before.some((word) => GLOBAL_IN_FRONT.test(word));
  const args = isGlobalInFront ? ['--global', ...own] : own;
  // `cargo +nightly install`: a word with a `+` picks the toolchain.
  const words = args.filter((word) => !/^[-+]/.test(word));
  if (!installer?.changes(words, args)) return;
  const options = args.slice(0, args.indexOf('--') >>> 0); // what follows `--` is for another program, or a name
  if (options.some((a) => (installer.says ?? ONLY_SAYS).test(a))) return;
  const inFront = installer.inFront ? valuesOf(before, installer.inFront) : [];
  // What is staged leaves the prefix alone: `DESTDIR=out make install PREFIX=/usr` writes to out/usr.
  const placing = inFront.length ? args.filter((arg) => !/^(?:--)?prefix(?:=|$)/i.test(arg)) : args;
  const named = [...inFront, ...(installer.folders?.(placing) ?? [])];
  if (named.length) return named;
  return installer.widely?.(args) === false ? undefined : [];
}

// ── jobs that run later ─────────────────────────────────────────────────────

/** How a time for `at` starts. After `npx --x look at this` quail reads `at this` as a command too. */
const AT_TIME =
  /^(?:now|noon|midnight|teatime|today|tomorrow|next|[-\d$`]|(?:mon|tue|wed|thu|fri|sat|sun)|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec))/i;

/**
 * Why a command that changes what runs later, without quail, has to ask, or undefined. The sandbox can't start
 * `crontab` or `at`, which are setuid, but by then the rest of the line has run.
 */
export function changesJobs([program, ...args]: string[]): string | undefined {
  if (program === 'crontab') {
    if (args.some((a) => /^-[^-u]*r/.test(a))) return 'removes all your scheduled jobs (crontab -r)';
    const lists = args.some((a) => /^-[^-ue]*l/.test(a) && !a.includes('e')) && !positionals(args, /^-[^-]*u$/).length;
    return lists ? undefined : 'replaces your scheduled jobs (crontab), which run without quail';
  }
  if (program === 'atrm') return 'removes a scheduled command (atrm)';
  if (program === 'at' || program === 'batch') {
    if (!AT_TIME.test(args[0] ?? '') && !(program === 'batch' && !args.length)) return;
    if (args.some((a) => /^-[^-qft]*[rd]/.test(a))) return `removes a scheduled command (${program})`;
    if (args.some((a) => /^-[^-qft]*[lc]/.test(a))) return;
    return `schedules a command to run later, without quail (${program})`;
  }
  if (program === 'brew' && args[0] === 'services' && /^(?:start|stop|restart|run|kill|cleanup)$/.test(args[1] ?? ''))
    return 'starts or stops a background service (brew services)';
  return changesSchedules([program, ...args]) ?? changesGrants([program, ...args]);
}

/** quail by the names it is started by: its command, the files of its build, and its source. */
const QUAIL = /(?:^|\/)(?:quail(?:@[^/]*|\.[cm]?js)?|dist\/app\.js|cli\.tsx)$/i;
/** Programs that start the one a later word names: they run a file, or a package's command. */
const STARTS_ANOTHER = /^(?:node|nodejs|bun|bunx|deno|tsx|ts-node|electron|npx|npm|pnpm|yarn)$/;
/** Programs that start one with more words than are on the line. */
const ADDS_WORDS = /^(?:xargs|parallel)$/;
/** The subcommand, and a word that a shell can make into it: a variable, a command's output, a glob, braces. */
const SCHEDULE = /^schedule$|[$`]|^\S*[{*?[]\S*$/;

/** The subcommands that change what quail may do by itself, or what it may read for that. */
const GRANTING = /^(?:assistant|keep|mail|recall|config)$/i;

/** What quail is told by a command that starts it, or undefined for one that doesn't. */
function quailArgs([program = '', ...args]: string[]): string[] | undefined {
  if (QUAIL.test(program)) return args;
  const name = program.replace(/[\d.]+$/, '');
  if (!STARTS_ANOTHER.test(name) && !ADDS_WORDS.test(name)) return;
  // `node $Q schedule rm 1`: a file named by a variable may be quail's when what follows is its subcommand. So may the
  // program in this folder (`node . keep`) or a script's (`npm run dev -- keep`), but tests get names to look for.
  const mayStart = (arg: string, i: number) =>
    /[$`]/.test(arg) ||
    (STARTS_ANOTHER.test(name) &&
      (/^\.\/?$/.test(arg) || (arg === '--' && !args.slice(0, i).some((before) => /test/i.test(before)))));
  const at = args.findIndex((arg, i) => {
    const next = args[i + 1] ?? '';
    if (QUAIL.test(arg)) return true;
    return next === 'schedule' ? /[$`]/.test(arg) : GRANTING.test(next) && mayStart(arg, i);
  });
  return at === -1 ? undefined : args.slice(at + 1);
}

/** What may stand between such a program and the file or package it runs, besides options and their values. */
const RUNS_NEXT = /^(?:run|exec|exe|x|dlx|start|watch)$/;
/** An option whose next word can be its value. */
const TAKES_NEXT = /^-(?!-$|y$|-yes$)[^=]*$/;

/**
 * What quail is told by a command whose program it is, or undefined. In `npx vitest run quail -c x` quail is a word for
 * vitest; changesSchedules counts it all the same, since a schedule goes on without the owner.
 */
function argsAsProgram([program = '', ...args]: string[]): string[] | undefined {
  if (QUAIL.test(program)) return args;
  if (!STARTS_ANOTHER.test(program.replace(/[\d.]+$/, ''))) return;
  const at = args.findIndex((arg, i) => {
    if (QUAIL.test(arg)) return true;
    const leadsOn = arg.startsWith('-') || STARTS_ANOTHER.test(arg) || RUNS_NEXT.test(arg);
    return !leadsOn && !TAKES_NEXT.test(args[i - 1] ?? '');
  });
  return QUAIL.test(args[at] ?? '') ? args.slice(at + 1) : undefined;
}

/** `-p TEXT`: the text is a prompt, whatever it looks like. */
const PROMPT = /^(?:-[wvhc]*p|--print)$/;

/** `-r ID`, `-rID` and `-c`, alone or behind options without a value, and their long names. */
const RESUMES = /^(?:-[wvh]*[rc]|--(?:resume|continue)(?:=|$))/;

/**
 * Why a quail command shows saved conversations, or undefined: it lists or searches them, goes on with one, or exports
 * one. It reads quail.db as naming the file does, only without the name.
 */
export function showsConversations(argv: string[]): string | undefined {
  const args = argsAsProgram(argv)?.filter((_, i, all) => !PROMPT.test(all[i - 1] ?? ''));
  if (!args) return;
  const options = args.slice(0, args.indexOf('--') >>> 0);
  const bench = subcommandAt(args, /^bench$/);
  const shows =
    options.some((a) => RESUMES.test(a)) ||
    subcommandAt(args, /^sessions$/) !== -1 ||
    (bench !== -1 && subcommandAt(args.slice(bench + 1), /^export$/) !== -1);
  return shows ? 'shows your saved conversations (quail)' : undefined;
}

const CHANGES_SCHEDULES = 'changes your scheduled runs (quail schedule), which go on without you';

/**
 * A command's text in pieces: what ends a command, or a word. The rest stands between two words, also of a command
 * written as a list in a script: `["schedule", "rm"]`. The text is read once from left to right, so a long one takes
 * no longer than its length, and no filler in front of a change hides it.
 */
const PIECES = /(?<end>[;&|()])|[^\s'",\\[\]();&|`]+/g;
/** quail by its name, also in a path. */
const NAMED = /\bquail(?:\.[cm]?js)?$/i;
/** The subcommand, and what is typed in a conversation, which can be handed to quail or to the terminal it runs in. */
const SUBCOMMAND = /^\/?schedule$/i;
/** What changes a schedule after it. `run.ts` and the `add/` of a sed script are other words. */
const ACTION = /^(?:add|rm|run|fire)$/i;
/** After quail's own name: a word that changes nothing, a redirection, or one of a sed script (`/quail schedule add/p`). */
const CHANGES_NOTHING = /^(?:list|-h|--help|>.*|[a-z]+\/.*)$/i;
/** A word after `rm`, `run` or `fire`, which take a number only: prose, as in "the schedule run works". */
const NO_NUMBER = /[ \t]+\p{L}/uy;
/** A whole word after `add` that says no time (src/schedule/when.ts). */
const NO_TIME =
  /[ \t]+(?!(?:hourly|daily|weekdays|weekends|sun|mon|tue|wed|thu|fri|sat)\b)\p{L}+(?=['"]?(?:[\s.,:!?)]|$))/iuy;
/** What gives a command no more words of its own: its end, a redirection or an option. */
const ADDS_NOTHING = /\s*(?:$|[;&|)]|\d?[<>]|--?[a-z])/iuy;
/**
 * What puts more words into a command than stand next to each other in the text: `xargs -I n q schedule rm n`, the keys
 * sent to a terminal one string after the other, and a script's own arguments (`bash -c 'q $0 1' "schedule rm"`).
 */
const FILLS_IN = /\b(?:xargs|parallel|zargs|send-keys)\b|\$[@*\d]/i;

/** Whether quail would refuse `action`, which ends at `end`, for the word after it. */
function isRefused(text: string, action: string, end: number): boolean {
  const refused = /^add$/i.test(action) ? NO_TIME : NO_NUMBER;
  refused.lastIndex = end;
  return refused.test(text);
}

/** Whether the words from `start` to `end` are all of one quoted string. */
const isQuoted = (text: string, start: number, end: number) =>
  /^(['"])[^'"]*\1$/.test(text.slice(Math.max(0, start - 1), end + 1));

/**
 * Whether the words from `start` to `end` are all of one quoted string, as a test's name or what to search for. Not when
 * a number, a time or another string comes next, since `zsh -c "q $*" _ "schedule rm" 1` makes one command of them.
 */
function isWholeString(text: string, action: string, start: number, end: number): boolean {
  if (!isQuoted(text, start, end)) return false;
  ADDS_NOTHING.lastIndex = end + 1;
  return ADDS_NOTHING.test(text) || isRefused(text, action, end + 1);
}

/**
 * Whether a command in the text gives a program the words that change quail's schedules. Which program doesn't matter,
 * since any name can stand for quail (an alias, a link, `node .`, `npm run dev`). After quail's own name, any word that
 * doesn't only list them counts.
 */
function hasScheduleChange(text: string): boolean {
  const fillsIn = FILLS_IN.test(text);
  let isQuail = false;
  /** Where `schedule` began, while only options and their values have come after it; `isLast` when none has. */
  let subcommand: { at: number; isLast: boolean } | undefined;
  let afterOption = false;
  for (const { 0: word, index: at, groups } of text.matchAll(PIECES)) {
    const end = at + word.length;
    if (groups?.end) [isQuail, subcommand, afterOption] = [false, undefined, false];
    else if (SUBCOMMAND.test(word)) [subcommand, afterOption] = [{ at, isLast: true }, false];
    else if (!subcommand) isQuail ||= NAMED.test(word);
    else if (isQuail && !CHANGES_NOTHING.test(word)) return true;
    else {
      const isMentioned =
        !fillsIn &&
        (isRefused(text, word, end) || (subcommand.isLast && isWholeString(text, word, subcommand.at, end)));
      if (ACTION.test(word) && !isMentioned) return true;
      const isOption = word.startsWith('-');
      subcommand = isOption || afterOption ? { at: subcommand.at, isLast: false } : undefined;
      afterOption = isOption;
    }
  }
  return false;
}

/**
 * Why a command's text has to ask, when it has a change to quail's schedules in it, or to what quail may do by itself:
 * the backstop for changesSchedules and changesGrants, which know only some of the programs that start another
 * (`screen`, `tmux`, `mise exec`, a script in `python -c`).
 */
export function schedulesText(text: string): string | undefined {
  if (hasScheduleChange(text)) return CHANGES_SCHEDULES;
  return hasGrantChange(text) ? CHANGES_GRANTS : undefined;
}

/**
 * Why a command that changes quail's own schedules has to ask, or undefined. They run without anyone there, so only
 * the owner makes them; the list alone (`quail schedule`, `quail schedule list`) changes nothing.
 */
function changesSchedules(argv: string[]): string | undefined {
  const args = quailArgs(argv);
  if (!args) return;
  const at = subcommandAt(args, SCHEDULE);
  const lists = args.slice(at + 1).every((word) => /^(?:list|-h|--help)$/.test(word));
  if (args[at] === 'schedule' && !lists) return CHANGES_SCHEDULES;
  if (ADDS_WORDS.test(argv[0]) || (at !== -1 && args[at] !== 'schedule'))
    return "starts quail with words that aren't on the line, which can change your scheduled runs (quail schedule) and what quail may do without you";
}

// ── what quail may do by itself ─────────────────────────────────────────────

const CHANGES_GRANTS = 'changes what quail may do without you';

/** The settings that decide what quail may do by itself, and what it reads and sends for that. */
const GRANT_KEY = /^(?:(?:assistant|sources|share|mail|live|recall)\.|models\.assistant$)/i;
/** A word that a shell makes into another: a variable, a command's output, a glob, braces. */
const UNREAD = /[$`*?[{]/;

/** Whether `quail config` with these words after it changes one of those settings, or may do so. */
function setsGrant(after: string[]): boolean {
  if (/^(?:get|list)$/.test(after[0] ?? '')) return false;
  const at = after.indexOf('set');
  if (at === -1) return after.some((word) => UNREAD.test(word));
  const words = after.slice(at + 1);
  // Any of them: an option's value can stand before the key.
  return words.some((word) => GRANT_KEY.test(word)) || UNREAD.test(words.find((word) => !word.startsWith('-')) ?? '');
}

/** Whether one of quail's GRANTING subcommands changes anything, with these words after it. */
function isGrant(subcommand: string, after: string[]): boolean {
  const words = after.join(' ');
  switch (subcommand.toLowerCase()) {
    case 'config':
      return setsGrant(after);
    case 'assistant':
      return !/^(?:|status|did(?: #?\d+)?|-h|--help)$/.test(words);
    case 'recall':
      return !/^(?:|-h|--help)$/.test(words);
    default:
      return true; // `keep` works by itself from then on, `mail` is where it sends from
  }
}

/**
 * Why a command that changes what quail may do by itself has to ask, or undefined. Only the owner decides that, so a yes
 * given to the model for commands doesn't cover it. Looking (`quail assistant status`, `quail recall`) changes nothing.
 */
function changesGrants(argv: string[]): string | undefined {
  const args = quailArgs(argv) ?? [];
  const grants = args.some((word, i) => {
    if (!GRANTING.test(word) || !isGrant(word, args.slice(i + 1))) return false;
    // Behind options alone, any of which may have taken the next word: `quail --model config assistant on`.
    return args.slice(0, i).every((before, j) => before.startsWith('-') || args[j - 1]?.startsWith('-'));
  });
  return grants ? CHANGES_GRANTS : undefined;
}

/** What changes something after a subcommand of any program: any name can stand for quail. `keep` is too plain a word. */
const GRANT_ACTIONS = new Map([
  [
    'assistant',
    /^(?:setup|on|off|phone|pause|resume|yes|no|edit|reply|back|now|settle|again|wrong|may|mission|teach|taught|watch|unwatch|quiet|loud|unread|draft|done|later|told|why|summary)$/i,
  ],
  ['recall', /^(?:on|off|find|day|forget|never|pause|resume|private)$/i],
  ['mail', /^(?:setup|remove)$/i],
]);
/** A word before a subcommand's name that makes it part of a sentence: "the assistant on the page". */
const ARTICLE = /^(?:the|an?|your|my|its|this|that|our)$/i;
/** After quail's own name: a word that changes nothing, a redirection, or one of a sed script. */
const ONLY_LOOKS = /^(?:status|did|-h|--help|>.*|[a-z]+\/.*)$/i;

/** A subcommand in a text, while only options and their values have come after it. */
interface OpenSubcommand {
  /** One of GRANTING, or `set` once that has come after `config`. */
  name: string;
  at: number;
  /** It comes after quail's own name, or is typed in a conversation (`/assistant on`). */
  isQuails: boolean;
}

/** The subcommand that `word` is, or undefined. "the assistant" is only one after quail's name. */
function subcommandIn(word: string, o: { at: number; before: string; isQuail: boolean }): OpenSubcommand | undefined {
  const isTyped = /^\/(?:assistant|recall)$/i.test(word);
  if (!isTyped && !GRANTING.test(word)) return;
  if (!o.isQuail && ARTICLE.test(o.before)) return;
  return { name: word.replace('/', '').toLowerCase(), at: o.at, isQuails: o.isQuail || isTyped };
}

/** Whether `word` changes something after the subcommand that is open. */
function changesAfter({ name, isQuails }: OpenSubcommand, word: string): boolean {
  if (name === 'set') return GRANT_KEY.test(word) || (isQuails && UNREAD.test(word));
  if (name === 'config') return false;
  return isQuails ? !ONLY_LOOKS.test(word) : !!GRANT_ACTIONS.get(name)?.test(word);
}

/**
 * Whether a command in the text gives a program the words that change what quail may do by itself, as hasScheduleChange
 * does for the schedules. After quail's own name any word counts that doesn't only look.
 */
function hasGrantChange(text: string): boolean {
  const fillsIn = FILLS_IN.test(text);
  /** Whether only options and their values have come after quail's name. */
  let isQuail = false;
  let open: OpenSubcommand | undefined;
  let before = '';
  for (const { 0: word, index: at, groups } of text.matchAll(PIECES)) {
    const isSkipped = word.startsWith('-') || before.startsWith('-');
    if (groups?.end) [isQuail, open] = [false, undefined];
    else {
      if (isQuail && /^(?:keep|mail)$/i.test(word)) return true;
      if (open && changesAfter(open, word)) {
        // Alone in quotes it is a test's name or what to search for.
        const isMentioned = !open.isQuails && isQuoted(text, open.at, at + word.length);
        if (fillsIn || !isMentioned) return true;
      }
      if (open?.name === 'config' && /^set$/i.test(word)) open = { ...open, name: 'set' };
      else if (!open || !isSkipped) open = subcommandIn(word, { at, before, isQuail });
      isQuail = NAMED.test(word) || (isQuail && isSkipped);
    }
    before = word;
  }
  return false;
}
