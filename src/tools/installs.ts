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
}

const first = (names: RegExp) => (words: string[]) => names.test(words[0] ?? '');
const some = (names: RegExp) => (words: string[]) => words.some((word) => names.test(word));
const folder = (option: RegExp) => (args: string[]) => valuesOf(args, option);

const ADDS_OR_REMOVES =
  /^(?:i|in|ins|install|add|un|uninstall|unlink|rm|r|remove|up|update|upgrade|reinstall|ln|link|dedupe)$/;

/** `-g`, `--global`, and npm's `--location=global`, which can be two words. */
const isGlobal = (args: string[]) =>
  args.some((a) => a === '--global' || (/^-[A-Za-z]+$/.test(a) && a.includes('g'))) ||
  valuesOf(args, /^--location(?:=|$)(.*)$/).includes('global');

/** Subcommands whose other words are for what they run: `npm test -- -g add` looks for the tests about adding. */
const RUNS_A_SCRIPT = /^(?:run|run-script|test|t|start|exec|x|dlx)$/;

const nodePackages: Installer = {
  // `npm link` puts the package where the global ones are.
  changes: (words, args) =>
    isGlobal(args) ? !RUNS_A_SCRIPT.test(words[0]) && some(ADDS_OR_REMOVES)(words) : first(/^(?:link|ln)$/)(words),
  folders: (args) => (isGlobal(args) ? valuesOf(args, /^--(?:prefix|global-dir)(?:=|$)(.*)$/) : []),
};

/** Without one of these options pip leaves the machine's own Python alone, or the packages go in an active venv. */
const SYSTEM_PYTHON = /^--(?:user|system|break-system-packages)$/;

const pythonPackages: Installer = {
  changes: some(/^(?:install|uninstall)$/),
  widely: (args) => args.some((a) => SYSTEM_PYTHON.test(a)),
  folders: folder(/^(?:-t|--(?:ta[a-z]*|prefix|root)(?:=|$))(.*)$/),
};

const systemPackages: Installer = {
  changes: some(/^(?:install|reinstall|remove|purge|autoremove|upgrade|full-upgrade|dist-upgrade|add|del)$/),
};

/** `make install` by a Makefile's usual variables: DESTDIR comes before whatever PREFIX says. */
function makeFolders(args: string[]): string[] {
  const staged = valuesOf(args, /^DESTDIR=(.+)$/);
  return staged.length ? staged : valuesOf(args, /^(?:PREFIX|prefix)=(.+)$/);
}

const make: Installer = {
  changes: (words, args) => some(/^(?:un)?install(?:-strip)?$/)(words) && !args.some((a) => /^-[^-CfIoW]*n/.test(a)),
  folders: makeFolders,
};

/** Programs that install, by their names without a version (`pip3.12`). */
const INSTALLERS = new Map<string, Installer>([
  ['npm', nodePackages],
  ['pnpm', nodePackages],
  ['bun', nodePackages],
  ['yarn', { changes: ([scope, does]) => scope === 'global' && ADDS_OR_REMOVES.test(does ?? '') }],
  ['corepack', { changes: first(/^(?:enable|disable)$/), folders: folder(/^--install-directory(?:=|$)(.*)$/) }],
  [
    'deno',
    { changes: (words, args) => isGlobal(args) && words[0] === 'install', folders: folder(/^--root(?:=|$)(.*)$/) },
  ],
  ['pip', pythonPackages],
  ['uv-pip', pythonPackages],
  ['uv-tool', { changes: first(/^(?:install|uninstall|upgrade)$/) }],
  [
    'pipx',
    { changes: first(/^(?:install|install-all|uninstall|uninstall-all|upgrade|upgrade-all|inject|reinstall)$/) },
  ],
  ['setup.py', { changes: some(/^(?:install|develop)$/), folders: folder(/^--(?:prefix|root|home)(?:=|$)(.*)$/) }],
  ['cargo', { changes: first(/^(?:install|uninstall)$/), folders: folder(/^--root(?:=|$)(.*)$/) }],
  ['go', { changes: first(/^install$/) }],
  [
    'gem',
    { changes: first(/^(?:install|uninstall|update|cleanup)$/), folders: folder(/^(?:-i|--install-dir(?:=|$))(.*)$/) },
  ],
  ['brew', { changes: first(/^(?:install|reinstall|uninstall|remove|rm|upgrade|link|unlink|cleanup|autoremove)$/) }],
  ...['apt', 'apt-get', 'apk', 'dnf', 'yum'].map((name): [string, Installer] => [name, systemPackages]),
  ['dpkg', { changes: (_, args) => args.some((a) => /^(?:-[irP]|--(?:install|remove|purge))$/.test(a)) }],
  ['make', make],
  ['gmake', make],
  ['ninja', make],
  [
    'cmake',
    {
      changes: (words, args) => args.includes('--install') || (args.includes('--build') && make.changes(words, [])),
      folders: folder(/^--prefix(?:=|$)(.*)$/),
    },
  ],
  ['meson', { changes: first(/^install$/), folders: folder(/^--destdir(?:=|$)(.*)$/) }],
]);

/** Options with which an installer only says what it would do, or what is there. */
const ONLY_SAYS = /^--(?:dry-run|simulate|just-print|recon|list|help)$/;

/** The name in INSTALLERS of what a command runs, and its arguments: `python3 -m pip install x` runs pip. */
function installerNamed([program = '', ...args]: string[]): [string, string[]] {
  const name = program.replace(/(?<![\d.])[\d.]+$/, '');
  if (name === 'uv' && /^(?:pip|tool)$/.test(args[0])) return [`uv-${args[0]}`, args.slice(1)];
  if (name !== 'python') return [name, args];
  const module = args.indexOf('-m');
  if (module !== -1) return installerNamed(args.slice(module + 1));
  return args[0]?.endsWith('setup.py') ? ['setup.py', args.slice(1)] : ['', []];
}

/**
 * The folders a command is told to install programs in, or undefined when it installs none, or only the project's.
 * The list is empty when no folder is named, as in `npm i -g x`: then the programs are the machine's. `before` holds
 * the words in front of the command too, where go is told its folder (`GOBIN=out go install`).
 */
export function installFolders(argv: string[], before: string[] = []): string[] | undefined {
  const [name, args] = installerNamed(argv);
  const installer = INSTALLERS.get(name);
  // `cargo +nightly install`: a word with a `+` picks the toolchain.
  const words = args.filter((word) => !/^[-+]/.test(word));
  if (!installer?.changes(words, args) || args.some((a) => ONLY_SAYS.test(a))) return;
  const named = name === 'go' ? valuesOf(before, /^GOBIN=(.+)$/) : (installer.folders?.(args) ?? []);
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
}
