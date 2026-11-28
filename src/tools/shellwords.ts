/**
 * A reader for POSIX sh command lines, shared by the command classifier (src/tools/shell.ts) and the
 * permission rules (src/settings.ts). It never runs or expands anything: it splits a line into statements,
 * removes the quotes, and says when the words it sees might not be the words that run.
 *
 * That last part is the `opaque` flag. A line is opaque when its effect can't be read without running it:
 * `$` expansions, `$(…)` and backticks, redirections and here-docs, subshells and groups, control flow,
 * comments, brace expansion, globs that could expand into an option or a program, unbalanced quotes and
 * line continuations. Callers fail closed on it: an opaque line is never safe and never allowed by a rule.
 *
 * For deny and ask rules it also lists every command the line could run. It looks inside substitutions,
 * groups, control flow, `sh -c '…'`, `eval`, `trap`, `env -S` and `find -exec`, and it strips assignments
 * and wrappers such as `sudo`, `env` and `xargs`. It lists every redirection's file too, so the command checks can
 * tell when a line writes into `.git/hooks` or reads `~/.ssh`.
 */

export interface Statement {
  /** The words, with quotes and escapes removed. Redirections and their files are left out. */
  argv: string[];
  /** The statement as written, trimmed. */
  raw: string;
}

/** A command the line could run, in one of its unwrapped forms. */
export interface Command extends Statement {
  /** Forms of the same invocation share this number: `sudo rm x` and `rm x` are one invocation. */
  invocation: number;
}

/** A redirection and its file, from any level of the line (`$(…)` and `sh -c` included). Here-docs are left out. */
export interface Redirect {
  operator: string;
  /** The file, with quotes removed. */
  target: string;
}

export interface ShellLine {
  /** The top-level statements, split on `;` `&&` `||` `|` `&` and newlines. */
  statements: Statement[];
  /** The words in `statements` might not be what runs (see the module comment). */
  opaque: boolean;
  /** Every command the line could run, nested ones included, in each of its unwrapped forms (see unwrapCommand). */
  commands: Command[];
  /** Every redirection, nested ones included. */
  redirects: Redirect[];
  /** What rules and danger patterns are matched against: the whole line, then each command as written and as words. */
  texts: string[];
}

/** How deep substitutions and nested scripts may go before the reader gives up and calls the line opaque. */
const MAX_DEPTH = 8;

export function parseShellLine(line: string): ShellLine {
  const found: Found = { commands: [], redirects: [], invocations: 0 };
  let statements: Statement[] = [];
  let opaque = true;
  try {
    const reader = new Reader(line, 0, 0, found);
    reader.read();
    statements = reader.statements;
    opaque = reader.opaque;
  } catch (e) {
    if (!(e instanceof TooDeep)) throw e;
  }
  const texts = new Set([line.trim()]);
  for (const c of found.commands) texts.add(c.raw).add(c.argv.join(' '));
  return { statements, opaque, commands: found.commands, redirects: found.redirects, texts: [...texts] };
}

// ── reading a line ──────────────────────────────────────────────────────────

class TooDeep extends Error {}

/** What the readers of every level of a line add to. */
interface Found {
  commands: Command[];
  redirects: Redirect[];
  invocations: number;
}

/** Operators whose next word is a here-doc delimiter or a here-string, not a file. */
const HERE_DOCS = new Set(['<<', '<<-', '<<<']);

const BLANKS = new Set([' ', '\t']);
/** Operators that end a statement, longest first so `&&` wins over `&`. */
const SEPARATORS = ['&&', '||', ';;', '|&', ';', '|', '&', '\n', '\r'];
/** Redirection operators, longest first. The word after one is a file or a here-doc delimiter, not an argument. */
const REDIRECTIONS = ['&>>', '<<<', '<<-', '&>', '<<', '>>', '<&', '>&', '<>', '>|', '<', '>'];
/** Characters that end a word. Each one is handled by Reader.read as a blank, a parenthesis or an operator. */
const WORD_END = new Set([...BLANKS, '\n', '\r', ';', '&', '|', '(', ')', '<', '>']);
/** Reserved words of control flow and grouping. The command after one still runs, so the reader skips them. */
const KEYWORDS = new Set([
  ...['if', 'then', 'elif', 'else', 'fi', 'while', 'until', 'for', 'do', 'done', 'case', 'esac'],
  ...['select', 'function', 'coproc', '!', '{', '}'],
]);
const GLOB = new Set(['*', '?', '[']);

interface Word {
  text: string;
  /** Some part was quoted or escaped, so it can't be a keyword. */
  quoted: boolean;
  /** It has an unquoted glob character. */
  glob: boolean;
  /** Its first character is an unquoted glob character, so it could expand to something like `-rf`. */
  globAtStart: boolean;
  start: number;
  end: number;
}

const isOneOf = (ch: string | undefined, set: string) => ch !== undefined && set.includes(ch);
const lineBreakLength = (s: string, i: number) => (s[i] === '\r' && s[i + 1] === '\n' ? 2 : 1);
const operatorAt = (s: string, i: number, operators: string[]) => operators.find((op) => s.startsWith(op, i));

/** Reads one level of a script: to the end of `src`, or for `$(…)`, to its closing parenthesis. */
class Reader {
  readonly statements: Statement[] = [];
  opaque = false;
  private readonly src: string;
  private readonly depth: number;
  /** Every command and redirection found so far, shared with the readers of nested scripts. */
  private readonly found: Found;
  /** Reading `$(…)`: an unmatched `)` ends it. */
  private readonly inSubstitution: boolean;
  private i: number;
  private argv: string[] = [];
  /** Where the current statement's text starts and ends. */
  private from = -1;
  private to = -1;
  /** The next word is the file of this redirection operator. */
  private redirectTarget: string | undefined;
  private parens = 0;

  constructor(src: string, start: number, depth: number, found: Found, inSubstitution = false) {
    if (depth > MAX_DEPTH) throw new TooDeep();
    this.src = src;
    this.i = start;
    this.depth = depth;
    this.found = found;
    this.inSubstitution = inSubstitution;
  }

  /** Reads statements to the end, or past the `)` that closes a substitution. Returns where it stopped. */
  read(): number {
    const s = this.src;
    while (this.i < s.length) {
      const c = s[this.i];
      if (BLANKS.has(c)) {
        this.i++;
        continue;
      }
      if (c === '\\' && isOneOf(s[this.i + 1], '\n\r')) {
        this.opaque = true; // a line continuation
        this.i += 1 + lineBreakLength(s, this.i + 1);
        continue;
      }
      if (c === ')' && this.inSubstitution && this.parens === 0) {
        this.endStatement();
        return this.i + 1;
      }
      if (c === '(' || c === ')') {
        this.opaque = true; // a subshell, a function definition, a case pattern
        this.endStatement();
        this.parens = Math.max(0, this.parens + (c === '(' ? 1 : -1));
        this.i++;
        continue;
      }
      const redirection = operatorAt(s, this.i, REDIRECTIONS);
      if (redirection) {
        this.opaque = true;
        this.touch(this.i, this.i + redirection.length);
        this.redirectTarget = redirection;
        this.i += redirection.length;
        continue;
      }
      const separator = operatorAt(s, this.i, SEPARATORS);
      if (separator) {
        this.endStatement();
        this.i += separator.length;
        continue;
      }
      this.addWord(this.readWord());
    }
    if (this.inSubstitution) this.opaque = true; // never closed
    this.endStatement();
    return this.i;
  }

  /** Adds a word to the statement, unless it is a redirection's file, a file descriptor number or a keyword. */
  private addWord(w: Word) {
    if (this.redirectTarget || (isFdNumber(w) && isOneOf(this.src[w.end], '<>'))) {
      const operator = this.redirectTarget;
      if (operator && !HERE_DOCS.has(operator)) this.found.redirects.push({ operator, target: w.text });
      this.redirectTarget = undefined;
      this.touch(w.start, w.end);
      return;
    }
    const commandPosition = this.argv.every((word) => ASSIGNMENT.test(word));
    if (commandPosition && !w.quoted && KEYWORDS.has(w.text)) {
      this.opaque = true;
      return;
    }
    // A glob can pick the program, or expand into options when a file is named like `-rf` or `--pre=x`.
    if (w.glob && (commandPosition || w.globAtStart || w.text.startsWith('-'))) this.opaque = true;
    this.touch(w.start, w.end);
    this.argv.push(w.text);
  }

  private touch(start: number, end: number) {
    if (this.from < 0) this.from = start;
    this.to = end;
  }

  private endStatement() {
    if (this.argv.length) {
      const statement = { argv: this.argv, raw: this.src.slice(this.from, this.to).trim() };
      this.statements.push(statement);
      collect(statement, this.depth, this.found);
    }
    this.argv = [];
    this.from = this.to = -1;
    this.redirectTarget = undefined;
  }

  private readWord(): Word {
    const s = this.src;
    const w: Word = { text: '', quoted: false, glob: false, globAtStart: false, start: this.i, end: this.i };
    while (this.i < s.length && !WORD_END.has(s[this.i])) {
      const c = s[this.i];
      if (c === '\\') this.readEscape(w);
      else if (c === "'") this.readSingleQuoted(w);
      else if (c === '"') this.readDoubleQuoted(w);
      else if (c === '`') w.text += this.readBackticks();
      else if (c === '$' && s[this.i + 1] === "'") this.readAnsiC(w);
      else if (c === '$' && s[this.i + 1] === '"') {
        this.opaque = true; // `$"…"` is translated through the locale, so what runs may differ
        this.i++;
        this.readDoubleQuoted(w);
      } else if (c === '$') w.text += this.readDollar();
      else {
        if (GLOB.has(c)) {
          w.globAtStart ||= w.text === '';
          w.glob = true;
        }
        // Brace expansion and groups, or a comment.
        if (c === '{' || c === '}' || (c === '#' && this.i === w.start)) this.opaque = true;
        w.text += c;
        this.i++;
      }
    }
    w.end = this.i;
    return w;
  }

  /** `\x` outside quotes is a literal x. A backslash before a line break joins the lines. */
  private readEscape(w: Word) {
    const s = this.src;
    const next = s[this.i + 1];
    if (next === undefined || next === '\n' || next === '\r') {
      this.opaque = true;
      this.i += next === undefined ? 1 : 1 + lineBreakLength(s, this.i + 1);
      return;
    }
    w.text += next;
    w.quoted = true;
    this.i += 2;
  }

  private readSingleQuoted(w: Word) {
    const s = this.src;
    const close = s.indexOf("'", this.i + 1);
    w.quoted = true;
    if (close < 0) {
      this.opaque = true;
      w.text += s.slice(this.i + 1);
      this.i = s.length;
      return;
    }
    w.text += s.slice(this.i + 1, close);
    this.i = close + 1;
  }

  /**
   * `$'…'` (bash and zsh ANSI-C quoting): decoded, so `$'\x72m'` is seen as `rm` by deny rules. The line is still
   * opaque, because sh and dash read it differently.
   */
  private readAnsiC(w: Word) {
    const s = this.src;
    this.opaque = true;
    w.quoted = true;
    this.i += 2;
    while (this.i < s.length && s[this.i] !== "'") {
      if (s[this.i] !== '\\') {
        w.text += s[this.i++];
        continue;
      }
      const [text, length] = ansiCEscape(s, this.i + 1);
      w.text += text;
      this.i += 1 + length;
    }
    if (this.i < s.length) this.i++; // the closing quote; an unclosed one is already opaque
  }

  /** Inside double quotes `\` escapes only `$ \` " \`, and `$` and backticks still expand. */
  private readDoubleQuoted(w: Word) {
    const s = this.src;
    w.quoted = true;
    this.i++;
    while (this.i < s.length && s[this.i] !== '"') {
      const c = s[this.i];
      const next = s[this.i + 1];
      if (c === '\\' && isOneOf(next, '\n\r')) {
        this.opaque = true;
        this.i += 1 + lineBreakLength(s, this.i + 1);
      } else if (c === '\\' && isOneOf(next, '$`"\\')) {
        w.text += next;
        this.i += 2;
      } else if (c === '$') w.text += this.readDollar();
      else if (c === '`') w.text += this.readBackticks();
      else {
        w.text += c;
        this.i++;
      }
    }
    if (this.i < s.length) this.i++;
    else this.opaque = true; // unbalanced
  }

  /** `$…` is an expansion, so the line is opaque. The commands inside `$(…)` and `${…}` are still collected. */
  private readDollar(): string {
    const s = this.src;
    const start = this.i;
    this.opaque = true;
    if (s[this.i + 1] === '(') this.i = new Reader(s, this.i + 2, this.depth + 1, this.found, true).read();
    else if (s[this.i + 1] === '{') this.readBracedParameter();
    else this.i++;
    return s.slice(start, this.i);
  }

  /** `${…}`, which may hold substitutions of its own (`${x:-$(cmd)}`). */
  private readBracedParameter() {
    const s = this.src;
    let depth = 0;
    this.i++; // onto the `{`
    while (this.i < s.length) {
      const c = s[this.i];
      if (c === '\\') this.i += 2;
      else if (c === '$') this.readDollar();
      else if (c === '`') this.readBackticks();
      else {
        this.i++;
        if (c === '{') depth++;
        if (c === '}' && --depth === 0) return;
      }
    }
  }

  /** `…` is a command substitution, read as a script of its own once its `\` escapes are undone. */
  private readBackticks(): string {
    const s = this.src;
    const start = this.i;
    this.opaque = true;
    let inner = '';
    this.i++;
    while (this.i < s.length && s[this.i] !== '`') {
      if (s[this.i] === '\\' && isOneOf(s[this.i + 1], '`$\\')) {
        inner += s[this.i + 1];
        this.i += 2;
      } else inner += s[this.i++];
    }
    if (this.i < s.length) this.i++;
    readScript(inner, this.depth + 1, this.found);
    return s.slice(start, this.i);
  }
}

const SIMPLE_ESCAPES: Record<string, string> = {
  a: '\x07',
  b: '\b',
  e: '\x1b',
  E: '\x1b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
  v: '\v',
  '\\': '\\',
  "'": "'",
  '"': '"',
  '?': '?',
};

/** One escape in `$'…'`, starting after the backslash: its text and how many characters it took. */
function ansiCEscape(s: string, i: number): [string, number] {
  const c = s[i];
  if (c === undefined) return ['\\', 0];
  if (c in SIMPLE_ESCAPES) return [SIMPLE_ESCAPES[c], 1];
  if (c === 'c' && s[i + 1] !== undefined) return [String.fromCharCode(s.charCodeAt(i + 1) & 0x1f), 2];
  const numeric = (digits: RegExp, max: number, radix: number, skip: number): [string, number] | undefined => {
    const m = digits.exec(s.slice(i + skip, i + skip + max));
    if (!m) return undefined;
    const code = Number.parseInt(m[0], radix);
    return [code <= 0x10ffff ? String.fromCodePoint(code) : '�', skip + m[0].length];
  };
  const decoded =
    (/[0-7]/.test(c) ? numeric(/^[0-7]{1,3}/, 3, 8, 0) : undefined) ??
    (c === 'x' ? numeric(/^[0-9a-fA-F]{1,2}/, 2, 16, 1) : undefined) ??
    (c === 'u' ? numeric(/^[0-9a-fA-F]{1,4}/, 4, 16, 1) : undefined) ??
    (c === 'U' ? numeric(/^[0-9a-fA-F]{1,8}/, 8, 16, 1) : undefined);
  return decoded ?? [`\\${c}`, 1];
}

/** The `2` in `2>&1`, or bash's `{fd}>`. */
const isFdNumber = (w: Word) => !w.quoted && /^(\d+|\{[A-Za-z_]\w*\})$/.test(w.text);

function readScript(code: string, depth: number, found: Found) {
  new Reader(code, 0, depth, found).read();
}

/** Records a statement's command in each unwrapped form, and reads any shell code hidden in its arguments. */
function collect(statement: Statement, depth: number, found: Found) {
  if (depth > MAX_DEPTH) throw new TooDeep();
  const invocation = found.invocations++;
  for (const argv of unwrapCommand(statement.argv)) {
    found.commands.push({ argv, raw: statement.raw, invocation });
    for (const code of embeddedScripts(argv)) readScript(code, depth + 1, found);
    for (const inner of findExecCommands(argv)) collect({ argv: inner, raw: statement.raw }, depth + 1, found);
  }
}

// ── code inside arguments ───────────────────────────────────────────────────

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);

/** Shell code a command runs from its own arguments: `sh -c CODE`, `eval WORDS…`, `trap CODE SIGNAL`, `env -S CODE`. */
function embeddedScripts([program, ...args]: string[]): string[] {
  if (SHELLS.has(program)) {
    const script = shellScript(args);
    return script === undefined ? [] : [script];
  }
  if (program === 'eval') return [args.join(' ')];
  if (program === 'trap') return args.filter((a) => a !== '--').slice(0, 1);
  if (program === 'env') return envSplitString(args);
  return [];
}

/** The script in `sh -c SCRIPT`: the first argument after the options, when one of them has `c` (`-c`, `-lc`). */
function shellScript(args: string[]): string | undefined {
  let wantsScript = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--' || arg === '-') return wantsScript ? args[i + 1] : undefined;
    if (!/^[-+]/.test(arg)) return wantsScript ? arg : undefined;
    if (arg.startsWith('--')) {
      if (arg === '--rcfile' || arg === '--init-file') i++;
      continue;
    }
    if (arg.startsWith('-') && arg.includes('c')) wantsScript = true;
    if (/[oO]/.test(arg)) i++; // `-o pipefail`, `+O extglob`: the option's name comes next
  }
  return undefined;
}

/** `env -S 'rm x'` (or `--split-string=…`) splits its string into a command line. */
function envSplitString(args: string[]): string[] {
  const split = /^(-[a-zA-Z0-9]*S|--split-string=?)/;
  const i = args.findIndex((a) => split.test(a));
  if (i < 0) return [];
  return [[args[i].replace(split, ''), ...args.slice(i + 1)].join(' ')];
}

const FIND_ACTIONS = new Set(['-exec', '-execdir', '-ok', '-okdir']);

/** `find … -exec CMD … ;` runs CMD for each file it finds. */
function findExecCommands([program, ...args]: string[]): string[][] {
  if (program !== 'find') return [];
  const found: string[][] = [];
  for (let i = 0; i < args.length; i++) {
    if (!FIND_ACTIONS.has(args[i])) continue;
    let end = i + 1;
    while (end < args.length && args[end] !== ';' && args[end] !== '+') end++;
    found.push(args.slice(i + 1, end));
    i = end;
  }
  return found;
}

// ── wrappers ────────────────────────────────────────────────────────────────

interface Wrapper {
  /** Options that take their value as the next argument (`-u root`). */
  valueOptions: string[];
  /** Arguments between the options and the command (`timeout DURATION cmd`). */
  positionals?: number;
}

/** Commands that run the rest of their arguments as another command. */
const WRAPPERS = new Map<string, Wrapper>([
  ['env', { valueOptions: ['-u', '--unset', '-C', '--chdir', '-S', '--split-string', '-P', '-L', '-U'] }],
  ['command', { valueOptions: [] }],
  ['builtin', { valueOptions: [] }],
  ['exec', { valueOptions: ['-a'] }],
  ['nohup', { valueOptions: [] }],
  ['time', { valueOptions: ['-f', '--format', '-o', '--output'] }],
  ['nice', { valueOptions: ['-n', '--adjustment'] }],
  [
    'sudo',
    {
      valueOptions: [
        ...['-u', '--user', '-g', '--group', '-h', '--host', '-p', '--prompt', '-C', '--close-from', '-D', '--chdir'],
        ...['-R', '--chroot', '-T', '--command-timeout', '-U', '--other-user', '-r', '--role', '-t', '--type'],
      ],
    },
  ],
  [
    'xargs',
    {
      valueOptions: [
        ...['-I', '-J', '-L', '-n', '-P', '-R', '-S', '-s', '-E', '-d', '-a'],
        ...['--max-lines', '--max-args', '--max-procs', '--max-chars', '--delimiter', '--arg-file'],
      ],
    },
  ],
  ['timeout', { valueOptions: ['-s', '--signal', '-k', '--kill-after'], positionals: 1 }],
  ['stdbuf', { valueOptions: ['-i', '--input', '-o', '--output', '-e', '--error'] }],
  ['noglob', { valueOptions: [] }], // zsh precommand modifiers
  ['nocorrect', { valueOptions: [] }],
]);

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;

/**
 * The forms a command takes on its way to the program that really runs: `sudo FOO=1 /bin/rm x` gives
 * `sudo FOO=1 /bin/rm x`, `FOO=1 /bin/rm x` and `rm x`. Each step strips leading `NAME=value` assignments,
 * reduces the program to its basename, and removes one wrapper with its options. Deny and ask rules are
 * matched against every form.
 */
export function unwrapCommand(argv: string[]): string[][] {
  const forms = [argv];
  let rest = argv;
  // Each round removes a wrapper's name or a brace group, so the line's length bounds the rounds.
  for (let rounds = argv.join(' ').length + 1; rounds > 0 && rest.length; rounds--) {
    rest = programFirst(rest);
    addForm(forms, rest);
    const wrapper = WRAPPERS.get(rest[0]);
    if (!wrapper) break;
    rest = skipWrapper(wrapper, rest.slice(1));
    addForm(forms, rest);
  }
  return forms.filter((form) => form.length > 0);
}

function addForm(forms: string[][], form: string[]) {
  if (form.join('\0') !== forms[forms.length - 1].join('\0')) forms.push(form);
}

/** Drops leading assignments, expands braces in the program name and reduces it to its basename. */
function programFirst(argv: string[]): string[] {
  const start = argv.findIndex((word) => !ASSIGNMENT.test(word));
  if (start < 0) return [];
  const [program, ...args] = argv.slice(start);
  const [first, ...extra] = expandBraces(program);
  return [basename(first), ...extra, ...args];
}

/** `/bin/rm` → `rm`; zsh's `=rm` → `rm`. */
const basename = (program: string) => program.replace(/^=/, '').split('/').at(-1) || program;

/** `{rm,x}` → `rm`, `x`: brace expansion, which the shell does before it looks the program up. */
function expandBraces(word: string): string[] {
  const m = /^(.*?)\{([^{}]*,[^{}]*)\}(.*)$/s.exec(word);
  return m ? m[2].split(',').map((alt) => m[1] + alt + m[3]) : [word];
}

/** The command after a wrapper's options (`-u root`, `-n5`, `--signal=KILL`, `--`) and positional arguments. */
function skipWrapper(wrapper: Wrapper, args: string[]): string[] {
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) {
    const option = args[i++];
    if (option === '--') break;
    if (wrapper.valueOptions.includes(option)) i++;
  }
  return args.slice(i + (wrapper.positionals ?? 0));
}
