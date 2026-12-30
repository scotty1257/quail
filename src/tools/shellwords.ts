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
  /**
   * Some word is an expansion the reader can't resolve (`$a`, `$(…)`), or a brace expansion too big to list, so
   * the words that run may differ from `argv`. Danger checks fail closed on it.
   */
  unresolved?: boolean;
}

/** A command the line could run, in one of its unwrapped forms. */
export interface Command extends Statement {
  /** Forms of the same invocation share this number: `sudo rm x` and `rm x` are one invocation. */
  invocation: number;
  /** A loop starts before it on the line, so what stands after it can run before it does again. */
  repeats?: boolean;
  /** It is in a group (`{ … }`, `( … )`) or in a nested script, so it can be part of a function's body. */
  nested?: boolean;
  /** The invocation whose words hold it: `sh -c 'touch x'` for the `touch`. It starts in the folder that one runs in. */
  heldBy?: number;
}

/** A function a line defines: `cat() { … }`, `function cat { … }`. It takes its name from any program. */
export interface FunctionDefinition {
  name: string;
  /** The invocation of the first command in its body. */
  from: number;
  /** The invocation of the first command after its body, or undefined when where that ends isn't plain. */
  to?: number;
  /** Its body is a group, and it is not itself defined in one, so where the body ends is plain. */
  plain: boolean;
}

/** A redirection and its file, from any level of the line (`$(…)` and `sh -c` included). Here-docs are left out. */
export interface Redirect {
  operator: string;
  /** The file, with quotes removed. */
  target: string;
  /** The file name holds an expansion (`> $LOG`), so it could be anything. */
  unresolved: boolean;
  /** The file descriptor before the operator, in `2>err` or `2>&1`. Absent for the default (stdout). */
  fd?: string;
  /** The invocation whose words hold it (see Command.heldBy). */
  heldBy?: number;
}

export interface ShellLine {
  /** The top-level statements, split on `;` `&&` `||` `|` `&` and newlines. */
  statements: Statement[];
  /** The words in `statements` might not be what runs (see the module comment). */
  opaque: boolean;
  /**
   * Opaque for a reason other than a redirection: a substitution, a group, control flow, a glob or quote quirk. A
   * quiet redirection (`2>&1`, `>/dev/null`) leaves this false, so a caller may still allow a read-only pipeline.
   */
  opaqueOther: boolean;
  /** The operators between the top-level statements, in order (`;`, `&&`, `||`, `|`, `&`, a newline). */
  connectors: string[];
  /** Every command the line could run, nested ones included, in each of its unwrapped forms (see unwrapCommand). */
  commands: Command[];
  /** The invocation of the second reading's first command, when there are two (see parseShellLine). */
  secondReading?: number;
  /** Every redirection, nested ones included. */
  redirects: Redirect[];
  /**
   * Some command on the line, at any level, is given input by the line itself: a pipe into it (`x | node`), or a
   * redirection or here-doc that reads (`< file`, `<<EOF`, `<<< text`, `<&3`). run_command gives a command no input of
   * its own, so this is the only way an interpreter with no script gets code to run. True when the line can't be read.
   */
  feedsInput: boolean;
  /**
   * Commands are nested deeper than MAX_DEPTH, or there are too many ways to read the line (LISTED_WORDS), so some are
   * missing from `commands`.
   */
  tooDeep: boolean;
  /** A zsh glob on the line could run code from its own text: `*(e:'rm x':)` (see QUALIFIER_CODE). */
  globRunsCode: boolean;
  /** The functions the line defines, in order. */
  functions: FunctionDefinition[];
  /** Commands can run side by side: after a `&`, in `<(…)`, or with a pipe out of a group or a loaded file. */
  overlaps: boolean;
  /** The variables a `for`, `select`, `foreach` or `coproc` on the line sets, with any word read as one of them. */
  loopVariables: string[];
  /** The words with a wildcard outside quotes (`u*`, not `'u*'`): the shell can fill in several names for one. */
  wildcards: string[];
  /** What rules and danger patterns are matched against: the whole line, then each command as written and as words. */
  texts: string[];
}

/** How deep substitutions and nested scripts may go before the reader gives up and calls the line opaque. */
const MAX_DEPTH = 8;

/**
 * How many words the reader lists for a line before it gives up in the same way: this many, and ten for each
 * character. When a wrapper has an option quail doesn't know, its command could start at any later word, so 300 files
 * after `npx --x eslint` take 45,000 words, and 20,000 would take more memory than node has.
 */
const LISTED_WORDS = 50_000;

/**
 * A line is read twice. The first reading takes `#` and here-doc bodies as ordinary text. The second skips comments
 * and here-doc bodies, so a quote in one can't swallow the lines after it. Where they differ, the second only adds
 * commands, redirections and reasons to be opaque: quail can mistake a `#` or `<<` that the shell reads as something
 * else (`[[ x =~ (#) ]]`, `$[1<<2]`), and that must never hide what the first reading found. `statements` and
 * `connectors` are the first reading's; an opaque line is never allowed by a rule, so nothing is allowed on them.
 */
export function parseShellLine(line: string): ShellLine {
  const literal = readLine(line, true);
  const aware = readLine(line, false);
  if (!aware.found.diverged) return shellLine(line, literal);
  const { commands, redirects, invocations } = literal.found;
  // One in a command's words can start in another folder in each reading, so it is no repeat.
  const seen = new Set(redirects.filter(({ heldBy }) => heldBy === undefined).map((r) => JSON.stringify(r)));
  const later = <T extends { heldBy?: number }>(item: T): T =>
    item.heldBy === undefined ? item : { ...item, heldBy: item.heldBy + invocations };
  const both = shellLine(line, {
    ...literal,
    opaque: literal.opaque || aware.opaque,
    opaqueOther: literal.opaqueOther || aware.opaqueOther,
    tooDeep: literal.tooDeep || aware.tooDeep,
    found: {
      ...literal.found,
      commands: [
        ...commands,
        ...aware.found.commands.map((c) => later({ ...c, invocation: c.invocation + invocations })),
      ],
      redirects: [...redirects, ...aware.found.redirects.filter((r) => !seen.has(JSON.stringify(r))).map(later)],
      feedsInput: literal.found.feedsInput || aware.found.feedsInput,
      globRunsCode: literal.found.globRunsCode || aware.found.globRunsCode,
      functions: [...literal.found.functions, ...aware.found.functions.map((f) => functionLater(f, invocations))],
      overlaps: literal.found.overlaps || aware.found.overlaps,
      loopVariables: [...literal.found.loopVariables, ...aware.found.loopVariables],
      wildcards: [...literal.found.wildcards, ...aware.found.wildcards],
    },
  });
  return { ...both, secondReading: invocations };
}

/** A function whose commands are counted after `invocations` others. */
const functionLater = ({ name, from, to, plain }: FunctionDefinition, invocations: number): FunctionDefinition => ({
  ...{ name, from: from + invocations, plain },
  ...(to !== undefined && { to: to + invocations }),
});

/**
 * The line without its comments and the bodies of its here-docs, for checks that would take prose or another
 * language's code for shell: `render(tree.name)` in a script being written looks like a zsh glob that runs code. A
 * shell given a here-doc as its input asks for that alone, so nothing that runs goes unseen. Text stays when it might
 * not be a comment or a body to the shell (see Reader.ambiguous), or is inside a nested script.
 */
export function runnableText(line: string): string {
  let text = '';
  let from = 0;
  for (const [start, end] of readLine(line, false).found.inert) {
    text += line.slice(from, start);
    from = end;
  }
  return text + line.slice(from);
}

/**
 * Whether the line stops inside a quote, backticks or a here-doc: its end is missing. A shell refuses most of these, but
 * it runs a here-doc without its end, on the part it has. Only what is sure counts, so `$(…` and nested scripts don't.
 */
export const stopsUnfinished = (line: string): boolean => readLine(line, false).found.unfinished;

/** What one reading of a line gives. */
interface Reading {
  statements: Statement[];
  opaque: boolean;
  opaqueOther: boolean;
  tooDeep: boolean;
  connectors: string[];
  found: Found;
}

/** One reading of a line; `literal` takes `#` and here-doc bodies as ordinary text. */
function readLine(line: string, literal: boolean): Reading {
  const found: Found = {
    commands: [],
    redirects: [],
    invocations: 0,
    heldBy: undefined,
    feedsInput: false,
    globRunsCode: false,
    functions: [],
    overlaps: false,
    loopVariables: [],
    wildcards: [],
    looped: false,
    backgrounded: false,
    wordsLeft: LISTED_WORDS + 10 * line.length,
    literal,
    diverged: false,
    inert: [],
    unfinished: false,
  };
  try {
    const reader = new Reader(line, 0, 0, found);
    reader.read();
    const { statements, opaque, opaqueOther, connectors } = reader;
    return { statements, opaque, opaqueOther, tooDeep: false, connectors: [...connectors], found };
  } catch (e) {
    if (!(e instanceof TooDeep)) throw e;
    found.feedsInput = true;
    return { statements: [], opaque: true, opaqueOther: true, tooDeep: true, connectors: [], found };
  }
}

function shellLine(line: string, { found, ...reading }: Reading): ShellLine {
  const texts = new Set([line.trim()]);
  for (const c of found.commands) texts.add(c.raw).add(c.argv.join(' '));
  const { commands, redirects, feedsInput, globRunsCode, functions, overlaps, loopVariables, wildcards } = found;
  const seen = { commands, redirects, feedsInput, globRunsCode, functions, overlaps, loopVariables, wildcards };
  return { ...reading, ...seen, texts: [...texts] };
}

// ── reading a line ──────────────────────────────────────────────────────────

class TooDeep extends Error {}

/** What the readers of every level of a line add to. */
interface Found {
  commands: Command[];
  redirects: Redirect[];
  invocations: number;
  /** The invocation whose words are being read as a script, if any (see Command.heldBy). */
  heldBy: number | undefined;
  feedsInput: boolean;
  globRunsCode: boolean;
  functions: FunctionDefinition[];
  overlaps: boolean;
  loopVariables: string[];
  wildcards: string[];
  /** A loop has started (see Command.repeats). */
  looped: boolean;
  /** A command has been sent to the background, so the next one runs beside it. */
  backgrounded: boolean;
  /** How many more words may be listed (see LISTED_WORDS). */
  wordsLeft: number;
  /** Take `#` and here-doc bodies as ordinary text (see parseShellLine). */
  literal: boolean;
  /** This reading met a comment or a here-doc, so it differs from the literal one. */
  diverged: boolean;
  /** Where the line's own comments and here-doc bodies start and end, in order (see runnableText). */
  inert: [number, number][];
  /** The line itself stops inside a quote, backticks or a here-doc (see stopsUnfinished). */
  unfinished: boolean;
}

/** Operators whose next word is a here-doc delimiter or a here-string, not a file. */
const HERE_DOCS = new Set(['<<', '<<-', '<<<']);

const BLANKS = new Set([' ', '\t']);
/** Operators that end a statement, longest first so `&&` wins over `&`. */
const SEPARATORS = ['&&', '||', ';;', '|&', '&!', '&|', ';', '|', '&', '\n', '\r'];
/** zsh's `&` that also disowns the command. bash reads `&!x` as `&` and a program called `!x`. */
const DISOWNS = new Set(['&!', '&|']);
/**
 * Redirection operators, longest first. The word after one is a file or a here-doc delimiter, not an argument. zsh
 * alone has `>>&`, and a `|` after any that writes (`>>|`, `&>|`); to bash those lines are errors, so nothing runs.
 */
const REDIRECTIONS = [
  ...['&>>|', '>>&|', '&>>', '&>|', '>>&', '>>|', '>&|', '<<<', '<<-'],
  ...['&>', '<<', '>>', '<&', '>&', '<>', '>|', '<', '>'],
];
/** Characters that end a word. Each one is handled by Reader.read as a blank, a parenthesis or an operator. */
const WORD_END = new Set([...BLANKS, '\n', '\r', ';', '&', '|', '(', ')', '<', '>']);
/**
 * What a `#` must follow to start a comment. Not `\r`: the reader ends a word there, but the shell takes it as part of
 * the word, so what comes after a `\r#` still runs.
 */
const BEFORE_COMMENT = new Set([...BLANKS, '\n', ';', '&', '|', '(', ')', '<', '>']);
/** Reserved words of control flow and grouping. The command after one still runs, so the reader skips them. */
const KEYWORDS = new Set([
  ...['if', 'then', 'elif', 'else', 'fi', 'while', 'until', 'for', 'do', 'done', 'case', 'esac'],
  ...['select', 'foreach', 'function', 'coproc', '!', '{', '}'],
]);
/** Reserved words whose next words name a variable the shell sets. */
const SETS_VARIABLE = new Set(['for', 'select', 'foreach', 'coproc']);
/** Reserved words after which a command can run more than once, or beside the ones that follow it (`coproc`). */
const LOOPS = new Set(['for', 'select', 'foreach', 'while', 'until', 'coproc']);
/** The builtins that run a file's lines in the shell itself: `source FILE`, `. FILE`. */
const LOADS = new Set(['source', '.']);
/** Whether a command loads a file into the shell it runs in. */
export const loadsFile = ([program, file]: string[]) => LOADS.has(program) && file !== undefined;
const GLOB = new Set(['*', '?', '[']);

/**
 * A parenthesised group attached to a word, which zsh reads as glob qualifiers (`*(.om[1,5])`) unless an unquoted `|`
 * or parenthesis is in it. A `$'` can match in one way only: with two, each `$'a'` in a group doubled the time.
 */
const QUALIFIERS = /\(((?:[^'"\\()|$]|\$(?!')|\\.|\$'(?:\\.|[^'\\])*'|'[^']*'|"(?:\\.|[^"\\])*")*)\)/sy;

/**
 * Qualifiers that run code: `e` and a string between two of the same character or in brackets (`e:'rm x':`), or `+`
 * and a command's name. With a `$` among them the qualifier itself could be hidden.
 */
const QUALIFIER_CODE = /e(.).*\1|e[[{<]|\+\w|\$/s;

/** The `()` of a function definition. bash allows blanks between them, and a line that a `\` joins to the next. */
const EMPTY_PARENS = /\((?:[ \t]|\\\r?\n)*\)/y;

/** What stands between a function's name and a body that is a group. zsh takes any command as the body. */
const GROUP_FOLLOWS = /(?:\s|\\\r?\n)*[{(]/y;

/**
 * A subscript or glob (`src/[id]`), a test (`[[ -d "$x" ]]`) and a group (`(a b)`) with no `#`, `<` or nested bracket
 * in it, so nothing in or after it can change what a later `#` or `<<` means (see Reader.ambiguous). A test with
 * arithmetic in it (`$[a[1 ]] <<2 ]`) isn't plain: a `]]` there doesn't end it.
 */
const PLAIN_GROUPS = [
  /\[[\w.-]*\]/y,
  /\[\[ (?:[^$#<()'"`\\\n]|\$(?!\[)|"[^"\\\n#<]*"|'[^'\n#<]*')* \]\](?=[\s;&|]|$)/y,
  /\([^#<()[\]'"`\\]*\)(?=[\s;&|]|$)/y,
];

/** Builtins that take `NAME=(…)` as an array, as a plain assignment does. */
const DECLARES = new Set(['declare', 'typeset', 'local', 'readonly', 'export']);

/** A here-doc whose body starts after the line being read. */
interface HereDoc {
  delimiter: string;
  /** `<<-`: leading tabs are dropped from the body and the terminator. */
  stripsTabs: boolean;
  /** No part of the delimiter was quoted, so the shell expands the body and a `\` joins its lines. */
  expands: boolean;
}

/**
 * The body of the here-doc that starts at `from`, and where the line after its terminator starts, or undefined when
 * no line ends it.
 */
function hereDocBody(src: string, from: number, doc: HereDoc): { body: string; next: number } | undefined {
  let joined = false;
  for (let at = from; at < src.length; ) {
    const newline = src.indexOf('\n', at);
    const end = newline < 0 ? src.length : newline;
    const written = src.slice(at, end);
    const line = doc.stripsTabs ? written.replace(/^\t+/, '') : written;
    if (!joined && line === doc.delimiter) return { body: src.slice(from, at), next: end + 1 };
    // An odd number of backslashes at the end joins the next line on, so that line can't be the terminator.
    joined = doc.expands && (/\\*$/.exec(written)?.[0].length ?? 0) % 2 === 1;
    at = end + 1;
  }
}

/** A part of a script and what to put in its place, for a shell that reads it another way (see Reader.readAs). */
interface Respelling {
  at: number;
  end: number;
  as: string;
}

interface Word {
  text: string;
  /** Some part was quoted or escaped, so it can't be a keyword. */
  quoted: boolean;
  /** It has an unquoted glob character. */
  glob: boolean;
  /** Its first character is an unquoted glob character, so it could expand to something like `-rf`. */
  globAtStart: boolean;
  /** It holds a `$…` or backtick expansion. */
  expands: boolean;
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
  /** Opaque for a reason a quiet redirection can't explain (see ShellLine.opaqueOther). */
  opaqueOther = false;
  /** The operators between this reader's statements; only the top-level reader's are exposed. */
  readonly connectors: string[] = [];
  /** A separator was seen and the statement after it may still come. */
  private pending: string | undefined;
  /** The file descriptor word before a redirection (`2` in `2>err`). */
  private fd: string | undefined;
  private readonly src: string;
  private readonly depth: number;
  /** Every command and redirection found so far, shared with the readers of nested scripts. */
  private readonly found: Found;
  /** Reading `$(…)`: an unmatched `)` ends it. */
  private readonly inSubstitution: boolean;
  private i: number;
  private argv: string[] = [];
  /** The next word can be the program: only assignments, or `time`, came before it in the statement. */
  private atProgram = true;
  /** Where the current statement's text starts and ends. */
  private from = -1;
  private to = -1;
  /** Where the statement's first `]]` ends: zsh runs what follows it as a command (`if [[ -n x ]] cmd`). */
  private testEnd: number | undefined;
  /** The statement follows a SETS_VARIABLE word. */
  private setsVariable = false;
  /** The statement follows `function`, so its words are names. */
  private namesFunction = false;
  /** Where the statement has a `!` right after an operator that writes: zsh reads `>! f` as `>| f`. */
  private forcedWrites: number[] = [];
  /** The next word is the file of this redirection operator. */
  private redirectTarget: string | undefined;
  /** The statement being read has a word with an expansion in it. */
  private unresolved = false;
  /** The word being read has an expansion in it. */
  private wordExpands = false;
  private parens = 0;
  /** How many `{ … }` groups are open. */
  private braces = 0;
  /** For each `case` that is open, how many `(` were when it started. */
  private cases: number[] = [];
  /** The functions whose body starts at the bracket at `at`, until it ends. */
  private body: { functions: FunctionDefinition[]; at: number } | undefined;
  /** The word before was `case`. */
  private startsCase = false;
  /** A bracket in the body so far may not be a group's, as in `echo }` and the patterns of a `case`. */
  private strayBrackets = false;
  /** What to respell so that this reader sees the script as another shell does (see readAs). */
  private zsh: Respelling[] = [];
  private bash: Respelling[] = [];
  private dash: Respelling[] = [];
  /** Set inside `((…))` to the parenthesis depth outside it: `<<` there is a shift, not a here-doc. */
  private arithmetic: number | undefined;
  /** The here-docs opened on this line, in order. */
  private hereDocs: HereDoc[] = [];
  /**
   * Something read so far could make a later `#` or `<<` mean something else to the shell than a comment or a here-doc:
   * a parenthesis (`[[ x =~ (#) ]]`, a zsh glob), a `[` in a word (`$[1<<2]`, `a[1<<2]=1`), or `&!`, which bash reads
   * another way. runnableText then keeps the text. PLAIN_GROUPS are the brackets that can't.
   */
  private ambiguous = false;
  /** Where the plain group being read ends. */
  private plainEnd = 0;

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
      if (c === '#' && this.startsComment()) {
        this.skipComment();
        continue;
      }
      if (c === '\\' && isOneOf(s[this.i + 1], '\n\r')) {
        this.markOpaque(); // a line continuation
        this.i += 1 + lineBreakLength(s, this.i + 1);
        continue;
      }
      if (c === ')' && this.inSubstitution && this.parens === 0) {
        this.endStatement();
        return this.i + 1;
      }
      if (c === '(' || c === ')') {
        this.markOpaque(); // a subshell, a function definition, a case pattern
        this.meetBracket();
        if (c === '(' && this.opensCodeQualifier()) this.found.globRunsCode = true;
        if (c === '(' && this.opensFunction()) this.defineFunctions(EMPTY_PARENS.lastIndex);
        if (c === '(' && this.redirectTarget !== undefined) this.found.overlaps = true; // `<(…)` runs beside its command
        this.endStatement();
        this.i++;
        if (c === ')' && this.cases.at(-1) === this.parens) continue; // `a)` ends a pattern, and no group
        if (c === '(' && s[this.i - 2] === '(') this.arithmetic ??= this.parens - 1;
        this.meetGroup(c, this.parens, this.i - 1);
        this.parens = Math.max(0, this.parens + (c === '(' ? 1 : -1));
        if (this.arithmetic !== undefined && this.parens <= this.arithmetic) this.arithmetic = undefined;
        continue;
      }
      const redirection = operatorAt(s, this.i, REDIRECTIONS);
      if (redirection) {
        this.opaque = true; // every redirect stays opaque to allow rules; only a quiet one clears the safe check below
        // A here-doc or an input redirect is not one of the quiet forms the safe check can see through.
        if (redirection.includes('<')) {
          this.found.feedsInput = true;
          this.opaqueOther = true;
        }
        this.touch(this.i, this.i + redirection.length);
        this.startsCase = false;
        this.redirectTarget = redirection;
        this.i += redirection.length;
        continue;
      }
      const separator = operatorAt(s, this.i, SEPARATORS);
      if (separator) {
        if (separator === '|' || separator === '|&') this.endPiped();
        else this.endStatement();
        if (separator === '&' || DISOWNS.has(separator)) this.found.backgrounded = true;
        this.pending = separator;
        if (DISOWNS.has(separator)) {
          this.markOpaque(); // only zsh reads it this way
          this.ambiguous = true;
          this.pending = '&';
        }
        this.i += separator.length;
        if (separator === '\n') this.readHereDocs();
        continue;
      }
      this.addWord(this.readWord());
    }
    if (this.inSubstitution) this.markOpaque(); // never closed
    this.endStatement();
    if (this.hereDocs.length) this.markUnfinished();
    for (const respellings of [this.zsh, this.bash, this.dash]) if (respellings.length) this.readAs(respellings);
    return this.i;
  }

  /**
   * Reads the script again as another shell does, where that could show commands this reading takes for something else:
   * - zsh runs ls in a group for `{ls}`, and ends the group in `{ ls}`, where bash looks for a program called `{ls`;
   * - bash takes `$$` for the process id wherever it stands, so in `$$'\'` the quotes are ordinary ones;
   * - dash has no `$'…'` at all.
   */
  private readAs(respellings: Respelling[]) {
    let text = '';
    let from = 0;
    for (const { at, end, as } of respellings) {
      text += this.src.slice(from, at) + as;
      from = end;
    }
    readScript(text + this.src.slice(from), this.depth + 1, this.found);
  }

  /** A nested script is read by guesses at times (a here-doc's text is one), so only the line itself counts. */
  private markUnfinished() {
    if (this.depth === 0) this.found.unfinished = true;
  }

  /** Whether the `#` here starts a comment. Not in `((…))`, where it can be a number's base. */
  private startsComment(): boolean {
    if (this.found.literal || this.arithmetic !== undefined) return false;
    return this.i === 0 || BEFORE_COMMENT.has(this.src[this.i - 1]) || this.src.startsWith('&!', this.i - 2);
  }

  /** Notes a bracket that could change what a later `#` or `<<` means, unless it is in a plain group. */
  private meetBracket() {
    if (this.ambiguous || this.i < this.plainEnd) return;
    for (const group of PLAIN_GROUPS) {
      group.lastIndex = this.i;
      if (!group.test(this.src)) continue;
      this.plainEnd = group.lastIndex;
      return;
    }
    this.ambiguous = true;
  }

  /** Whether the `(` here starts zsh glob qualifiers that could run code: attached to a word, and not `NAME=(…)`. */
  private opensCodeQualifier(): boolean {
    const before = this.src[this.i - 1];
    if (before !== ')' && this.to !== this.i) return false; // not right after a word or another group
    if (this.opensArray()) return false;
    QUALIFIERS.lastIndex = this.i;
    return QUALIFIER_CODE.test(QUALIFIERS.exec(this.src)?.[1] ?? '');
  }

  /** Whether the `(` here opens an array: `NAME=(…)` on its own, after other assignments or after `declare`. */
  private opensArray(): boolean {
    if (this.src[this.i - 1] !== '=') return false;
    // Written plainly: `\typeset a=(…)` is an ordinary command to zsh, and its argument a glob.
    const declares = DECLARES.has(this.argv[0]) && this.src.startsWith(this.argv[0], this.from);
    return declares || this.argv.every((word) => ASSIGNMENT.test(word));
  }

  /** Whether the `(` here is the `()` after a function's name. zsh's `() { … }` has no name, so it renames nothing. */
  private opensFunction(): boolean {
    if (!this.argv.length || this.redirectTarget !== undefined || this.opensArray()) return false;
    EMPTY_PARENS.lastIndex = this.i;
    return EMPTY_PARENS.test(this.src);
  }

  /** Notes the functions the statement's words name, whose body starts at `body`. */
  private defineFunctions(body: number) {
    GROUP_FOLLOWS.lastIndex = body;
    const plain = GROUP_FOLLOWS.test(this.src) && !this.isNested();
    const functions = this.argv.map((name) => ({ name, from: this.found.invocations, plain }));
    this.found.functions.push(...functions);
    if (plain) this.body = { functions, at: GROUP_FOLLOWS.lastIndex - 1 };
  }

  /** Notes where a function's body starts and ends, at a bracket at `at` with `outer` groups of its kind open. */
  private meetGroup(bracket: string, outer: number, at: number) {
    if (!this.body) return;
    const { functions, at: start } = this.body;
    const next = this.found.invocations;
    if (at === start) {
      this.strayBrackets = false;
      for (const defined of functions) defined.from = next;
    } else if (at > start && outer === 1 && bracket === (this.src[start] === '{' ? '}' : ')')) {
      if (!this.strayBrackets) for (const defined of functions) defined.to = next;
      this.body = undefined;
    }
  }

  private isNested() {
    return this.depth > 0 || this.parens > 0 || this.braces > 0;
  }

  /** Notes text the shell surely takes as a comment or a here-doc body, so runnableText can leave it out. */
  private markInert(start: number, end: number) {
    if (this.depth === 0 && !this.ambiguous) this.found.inert.push([start, end]);
  }

  /**
   * Moves to the newline that ends a comment, so a quote inside it can't swallow the lines after. The line stays
   * opaque, so no allow rule covers it.
   */
  private skipComment() {
    this.markOpaque();
    this.found.diverged = true;
    const start = this.i;
    const newline = this.src.indexOf('\n', start);
    this.i = newline < 0 ? this.src.length : newline;
    this.markInert(start, this.i);
  }

  /**
   * Skips the bodies of the here-docs opened on the line that just ended, so a quote in one can't swallow the commands
   * after it. Each body is still read as a script of its own, for `sh <<EOF`, and for a `<<` that was not a here-doc
   * after all: no line goes unread. A body nothing ends is left to be read as the lines that follow.
   */
  private readHereDocs() {
    for (const doc of this.hereDocs.splice(0)) {
      const found = hereDocBody(this.src, this.i, doc);
      if (!found) return this.markUnfinished();
      this.markInert(this.i, this.i + found.body.length);
      this.i = found.next;
      readScript(found.body, this.depth + 1, this.found);
      // A quote in the body is plain text to the shell, so it can't hide a `$(…)` from this second pass.
      if (doc.expands) new Reader(found.body, 0, this.depth + 1, this.found).readExpansions();
    }
  }

  /** Collects the commands in every `$(…)` and backtick pair of a here-doc body. */
  readExpansions() {
    const s = this.src;
    while (this.i < s.length) {
      if (s[this.i] === '\\') this.i += 2;
      else if (s[this.i] === '$') this.readDollar();
      else if (s[this.i] === '`') this.readBackticks();
      else this.i++;
    }
  }

  /** Notes the here-doc whose delimiter is `w`. */
  private openHereDoc(operator: string, w: Word) {
    if (this.found.literal || operator === '<<<' || this.arithmetic !== undefined || w.expands) return;
    // In a CRLF line the shell takes the `\r` as part of the delimiter. A `\r` anywhere else is left unread as one.
    const carriageReturn = this.src[w.end] === '\r';
    if (carriageReturn && this.src[w.end + 1] !== '\n') return;
    const delimiter = carriageReturn ? `${w.text}\r` : w.text;
    this.found.diverged = true;
    this.hereDocs.push({ delimiter, stripsTabs: operator === '<<-', expands: !w.quoted });
  }

  /** Adds a word to the statement, unless it is a redirection's file, a file descriptor number or a keyword. */
  private addWord(w: Word) {
    if (this.redirectTarget) {
      const operator = this.redirectTarget;
      this.redirectTarget = undefined;
      if (HERE_DOCS.has(operator)) this.openHereDoc(operator, w);
      else {
        const { heldBy } = this.found;
        const redirect = { operator, target: w.text, unresolved: w.expands, fd: this.fd };
        this.found.redirects.push(heldBy === undefined ? redirect : { ...redirect, heldBy });
        if (operator.includes('>') && !operator.endsWith('|') && this.src[w.start] === '!')
          this.forcedWrites.push(w.start);
        // Only `2>&1` and a plain `>/dev/null` leave the line readable to the safe check; anything else may write.
        const quiet =
          !w.expands &&
          ((operator === '>' && w.text === '/dev/null') || (operator === '>&' && this.fd === '2' && w.text === '1'));
        if (!quiet) this.markOpaque();
      }
      this.fd = undefined;
      this.touch(w.start, w.end);
      return;
    }
    if (isFdNumber(w) && isOneOf(this.src[w.end], '<>')) {
      this.fd = w.text;
      this.touch(w.start, w.end);
      return;
    }
    // A group's brace ends what came before it wherever it stands (`time { rm x; }`, `function f { … }`), so the
    // commands inside are read as commands. Where bash would take it as a plain word, splitting only adds commands.
    if (!w.quoted && (w.text === '{' || w.text === '}')) {
      this.markOpaque();
      // bash takes it for a word after a command's name (`echo }`), and the group goes on.
      const opens = w.text === '{' && (this.namesFunction || this.argv.every((word) => word === 'time'));
      if (this.argv.length && !opens) this.strayBrackets = true;
      this.endStatement();
      this.meetGroup(w.text, this.braces, w.start);
      this.braces = Math.max(0, this.braces + (w.text === '{' ? 1 : -1));
      return;
    }
    const commandPosition = this.atProgram && this.argv.at(-1) !== 'time';
    if (commandPosition && !w.quoted && KEYWORDS.has(w.text)) {
      this.markOpaque();
      if (w.text === 'function') this.namesFunction = true;
      if (LOOPS.has(w.text)) this.found.looped = true;
      this.startsCase = w.text === 'case';
      if (this.startsCase) {
        this.strayBrackets = true;
        this.cases.push(this.parens);
      }
      if (w.text === 'esac') this.cases.pop();
      this.setsVariable = SETS_VARIABLE.has(w.text);
      return;
    }
    // A glob can pick the program, or expand into options when a file is named like `-rf` or `--pre=x`.
    if (w.glob && (commandPosition || w.globAtStart || w.text.startsWith('-'))) this.markOpaque();
    this.touch(w.start, w.end);
    // `case $MODE in` compares the variable. It is read as the words of a command that does nothing, not as a program.
    if (this.startsCase && /^[$`]/.test(w.text)) this.argv.push(':');
    this.startsCase = false;
    this.argv.push(w.text);
    this.atProgram &&= ASSIGNMENT.test(w.text) || w.text === 'time';
    if (w.expands) this.unresolved = true;
    if (w.glob) this.found.wildcards.push(w.text);
    if (w.text === ']]' && !w.quoted) this.testEnd ??= w.end;
  }

  private touch(start: number, end: number) {
    if (this.from < 0) this.from = start;
    this.to = end;
  }

  /** Ends a statement whose output a `|` hands on. */
  private endPiped() {
    this.found.feedsInput = true;
    const isGroup = !this.argv.length; // `{ …; } |`, `done |`: every command in it runs beside the next one
    const from = this.found.commands.length;
    this.endStatement();
    if (isGroup || this.found.commands.slice(from).some(({ argv }) => loadsFile(argv))) this.found.overlaps = true;
  }

  private endStatement() {
    if (this.forcedWrites.length) {
      // bash writes a file called `!`, so the statement is read both ways: zsh's program can be a word further on.
      let asZsh = this.src.slice(0, this.to);
      for (const at of this.forcedWrites) asZsh = `${asZsh.slice(0, at)}|${asZsh.slice(at + 1)}`;
      readScript(asZsh.slice(this.from), this.depth + 1, this.found);
      this.forcedWrites = [];
    }
    if (this.argv.length) {
      const raw = this.src.slice(this.from, this.to).trim();
      const statement: Statement = { argv: this.argv, raw, ...(this.unresolved && { unresolved: true }) };
      this.statements.push(statement);
      if (this.pending !== undefined) this.connectors.push(this.pending);
      this.pending = undefined;
      // `function f() {` was noted at its `()`.
      if (this.namesFunction && !this.body) this.defineFunctions(this.to);
      collect(statement, this.depth, this.found, this.isNested());
      // Read again as a script of its own, so where the shell sees no test this only adds commands.
      const afterTest = this.testEnd === undefined ? '' : this.src.slice(this.testEnd, this.to);
      if (afterTest.trim()) readScript(afterTest, this.depth + 1, this.found);
      const values = this.argv.indexOf('in');
      if (this.setsVariable) this.found.loopVariables.push(...this.argv.slice(0, values < 0 ? undefined : values));
    }
    this.testEnd = undefined;
    this.startsCase = false;
    this.setsVariable = false;
    this.namesFunction = false;
    this.atProgram = true;
    this.argv = [];
    this.from = this.to = -1;
    this.redirectTarget = undefined;
    this.fd = undefined;
    this.unresolved = false;
  }

  /** Marks the line opaque in a way no quiet redirection explains. */
  private markOpaque() {
    this.opaque = true;
    this.opaqueOther = true;
  }

  private readWord(): Word {
    const s = this.src;
    const w: Word = {
      text: '',
      quoted: false,
      glob: false,
      globAtStart: false,
      expands: false,
      start: this.i,
      end: this.i,
    };
    this.wordExpands = false;
    let braces = 0; // open in this word
    let dollars = 0; // that stand alone right before this character
    while (this.i < s.length && !WORD_END.has(s[this.i])) {
      const c = s[this.i];
      if (c === '\\') this.readEscape(w);
      else if (c === "'") this.readSingleQuoted(w);
      else if (c === '"') this.readDoubleQuoted(w);
      else if (c === '`') w.text += this.readBackticks();
      else if (c === '$' && s[this.i + 1] === "'") this.readAnsiC(w, dollars % 2 === 1);
      else if (c === '$' && s[this.i + 1] === '"') {
        this.markOpaque(); // `$"…"` is translated through the locale, so what runs may differ
        this.i++;
        this.readDoubleQuoted(w);
      } else if (c === '$') {
        const read = this.readDollar();
        w.text += read;
        if (read === '$') {
          dollars++;
          continue;
        }
      } else {
        if (GLOB.has(c)) {
          // `[` on its own is the test command; in a word it can be a subscript or `$[…]`.
          if (c === '[' && (w.text || !BLANKS.has(s[this.i + 1]))) this.meetBracket();
          w.globAtStart ||= w.text === '';
          w.glob = true;
        }
        // Brace expansion and groups, or a `#` after a `\r`, which the shell reads differently.
        if (c === '{' || c === '}' || (c === '#' && this.i === w.start)) this.markOpaque();
        const isWord = this.i === w.start && (this.i + 1 === s.length || WORD_END.has(s[this.i + 1]));
        const opensGroup = c === '{' && this.i === w.start && this.atProgram && this.redirectTarget === undefined;
        const closesGroup = c === '}' && braces === 0;
        if ((opensGroup || closesGroup) && !isWord) this.zsh.push({ at: this.i, end: this.i + 1, as: ` ${c} ` });
        else if (c === '{') braces++;
        else if (c === '}') braces--;
        w.text += c;
        this.i++;
      }
      dollars = 0;
    }
    w.end = this.i;
    w.expands = this.wordExpands;
    return w;
  }

  /** `\x` outside quotes is a literal x. A backslash before a line break joins the lines. */
  private readEscape(w: Word) {
    const s = this.src;
    const next = s[this.i + 1];
    if (next === undefined || next === '\n' || next === '\r') {
      this.markOpaque();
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
      this.markOpaque();
      this.markUnfinished();
      w.text += s.slice(this.i + 1);
      this.i = s.length;
      return;
    }
    w.text += s.slice(this.i + 1, close);
    this.i = close + 1;
  }

  /**
   * `$'…'` (bash and zsh ANSI-C quoting): decoded, so `$'\x72m'` is seen as `rm` by deny rules. The line is still
   * opaque, because sh and dash read it differently. After a `$` that takes this one (`isPid`, in `$$'…'`) bash reads
   * ordinary quotes. That only changes where they end when there is a `\'` in them.
   */
  private readAnsiC(w: Word, isPid: boolean) {
    const s = this.src;
    const plain = { at: this.i + 1, end: this.i + 1, as: '""' };
    let escapesQuote = false;
    this.markOpaque();
    w.quoted = true;
    this.i += 2;
    while (this.i < s.length && s[this.i] !== "'") {
      if (s[this.i] !== '\\') {
        w.text += s[this.i++];
        continue;
      }
      escapesQuote ||= s[this.i + 1] === "'";
      const [text, length] = ansiCEscape(s, this.i + 1);
      w.text += text;
      this.i += 1 + length;
    }
    if (this.i < s.length)
      this.i++; // the closing quote
    else this.markUnfinished(); // already opaque
    if (!escapesQuote) return;
    if (isPid) this.bash.push(plain);
    this.dash.push(plain);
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
        this.markOpaque();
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
    else {
      this.markOpaque(); // unbalanced
      this.markUnfinished();
    }
  }

  /** `$…` is an expansion, so the line is opaque. The commands inside `$(…)` and `${…}` are still collected. */
  private readDollar(): string {
    const s = this.src;
    const start = this.i;
    this.markOpaque();
    this.wordExpands = true;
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
    this.markOpaque();
    this.wordExpands = true;
    let inner = '';
    this.i++;
    while (this.i < s.length && s[this.i] !== '`') {
      if (s[this.i] === '\\' && isOneOf(s[this.i + 1], '`$\\')) {
        inner += s[this.i + 1];
        this.i += 2;
      } else inner += s[this.i++];
    }
    if (this.i < s.length) this.i++;
    else this.markUnfinished();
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

/**
 * Records a statement's command in each unwrapped form, as written and with its braces expanded, and reads any shell
 * code hidden in its arguments.
 */
function collect(statement: Statement, depth: number, found: Found, nested = depth > 0) {
  if (depth > MAX_DEPTH) throw new TooDeep();
  const invocation = found.invocations++;
  const { heldBy } = found;
  if (found.backgrounded) found.overlaps = true;
  const expanded = expandWords(statement.argv);
  const unresolved = statement.unresolved || expanded === undefined;
  const variants = [statement.argv];
  if (expanded && expanded.join('\0') !== statement.argv.join('\0')) variants.push(expanded);
  const list = (words: number) => {
    found.wordsLeft -= words;
    if (found.wordsLeft < 0) throw new TooDeep();
  };
  for (const variant of variants)
    for (const argv of unwrapCommand(variant, list)) {
      found.commands.push({
        ...{ argv, raw: statement.raw, invocation },
        ...(unresolved && { unresolved: true }),
        ...(found.looped && { repeats: true }),
        ...(nested && { nested: true }),
        ...(heldBy !== undefined && { heldBy }),
      });
      found.heldBy = invocation;
      for (const code of [...embeddedScripts(argv, list), ...variableScripts(argv)]) readScript(code, depth + 1, found);
      for (const inner of findExecCommands(argv))
        collect({ argv: inner, raw: statement.raw, unresolved }, depth + 1, found);
      found.heldBy = heldBy;
    }
}

// ── brace expansion ─────────────────────────────────────────────────────────

/** More words than this from one brace expansion and the reader stops listing them (the command is unresolved). */
const MAX_BRACE_WORDS = 256;

/** Every word brace-expanded, the way bash does before it runs a command: `rm -{r,f} x` is `rm -r -f x`. */
function expandWords(argv: string[]): string[] | undefined {
  const out: string[] = [];
  for (const word of argv) {
    const words = expandBraces(word, MAX_BRACE_WORDS - out.length);
    if (!words) return undefined;
    out.push(...words);
  }
  return out;
}

/**
 * The words a brace expansion gives, nested ones included (`{{rm,a},b}` is `rm a b`), or undefined when there would
 * be more than `limit`. A group without a comma (`{}`, `{x}`) is literal, as in bash. Ranges (`{1..3}`) are left as
 * they are.
 */
export function expandBraces(word: string, limit = MAX_BRACE_WORDS): string[] | undefined {
  const group = firstBraceGroup(word);
  if (!group) return [word];
  const out: string[] = [];
  for (const alternative of group.alternatives) {
    const words = expandBraces(
      word.slice(0, group.start) + alternative + word.slice(group.end + 1),
      limit - out.length,
    );
    if (!words || out.length + words.length > limit) return undefined;
    out.push(...words);
  }
  return out;
}

/** The first `{…,…}` in a word: where it starts and ends, and its alternatives split on top-level commas. */
function firstBraceGroup(word: string): { start: number; end: number; alternatives: string[] } | undefined {
  for (let start = word.indexOf('{'); start >= 0; start = word.indexOf('{', start + 1)) {
    let depth = 0;
    const cuts = [start];
    for (let j = start; j < word.length; j++) {
      const c = word[j];
      if (c === '{') depth++;
      else if (c === ',' && depth === 1) cuts.push(j);
      else if (c === '}' && --depth === 0) {
        if (cuts.length === 1) break; // no comma: literal
        cuts.push(j);
        const alternatives = cuts.slice(1).map((cut, k) => word.slice(cuts[k] + 1, cut));
        return { start, end: j, alternatives };
      }
    }
  }
  return undefined;
}

// ── code inside arguments ───────────────────────────────────────────────────

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'fish', 'csh', 'tcsh', 'busybox']);

/** Variables whose value git, a pager or a program that opens an editor hands to a shell. */
const RUN_VALUES = new Set([
  ...['GIT_SSH', 'GIT_SSH_COMMAND', 'GIT_EXTERNAL_DIFF', 'GIT_EDITOR', 'GIT_SEQUENCE_EDITOR', 'GIT_PAGER'],
  ...['GIT_ASKPASS', 'GIT_PROXY_COMMAND', 'SSH_ASKPASS', 'SUDO_ASKPASS', 'EDITOR', 'VISUAL', 'PAGER', 'MANPAGER'],
  ...['LESSOPEN', 'LESSCLOSE', 'BROWSER', 'RSYNC_RSH'],
]);

/** Commands whose words set variables for what runs after them. */
const SETS_VARIABLES = new Set(['env', 'export', 'declare', 'typeset', 'local', 'readonly']);

/** The code in the variables a command sets: `EDITOR='rm x' git commit` runs `rm x FILE`. */
function variableScripts(argv: string[]): string[] {
  const program = argv.findIndex((word) => !ASSIGNMENT.test(word));
  const setting = SETS_VARIABLES.has(argv[0]) ? argv : argv.slice(0, program < 0 ? undefined : program);
  return setting.flatMap((word) => {
    const [, name = '', value = ''] = /^(\w+)\+?=!?(.*)$/s.exec(word) ?? []; // git runs an alias of `!cmd` as `cmd`
    return RUN_VALUES.has(name) || /^GIT_CONFIG_VALUE_\d+$/.test(name) ? [value] : [];
  });
}

/**
 * The settings whose value git runs as a command, from `git help --config`. git reads the first and last part of a name
 * in any case. The last pattern goes by the last part alone: a match only has the value judged as a command line.
 */
const GIT_RUN_KEYS = [
  /^(?:alias|pager)\./i,
  /^(?:core\.(?:pager|editor|fsmonitor|askpass|gitproxy)|sequence\.editor|diff\.external)$/i,
  /^(?:interactive\.difffilter|imap\.tunnel|gc\.recentobjectshook|uploadpack\.packobjectshook)$/i,
  /\.(?:\w*cmd|\w*command|helper|program|textconv|driver|clean|smudge|process|uploadpack|receivepack|update)$/i,
];

/** The code in the settings a git command is given: `git -c core.pager=CODE log`, `git clone --config KEY=CODE`. */
function gitSettingScripts(args: string[]): string[] {
  return args.flatMap((arg, i) => {
    const [, option, attached] = /^(-[a-z]*?c|--config(?:-env)?)=?(.*)$/s.exec(arg) ?? [];
    if (!option) return [];
    const [, key = '', value = ''] = /^([^=]*)=(.*)$/s.exec(attached || (args[i + 1] ?? '')) ?? [];
    if (!GIT_RUN_KEYS.some((pattern) => pattern.test(key))) return [];
    if (option === '--config-env') return [`$${value}`]; // names the variable that holds the value
    // An alias is a git command, unless it starts with the `!` that hands it to a shell.
    const isGitCommand = /^alias\./i.test(key) && !value.startsWith('!');
    return [isGitCommand ? `git ${value}` : value.replace(/^!/, '')];
  });
}

/** Programs whose `-c CODE` (or `--command CODE`) a shell runs. `script -c` is Linux's; macOS's takes the words. */
const TAKES_SCRIPT = new Set(['su', 'flock', 'script', 'emulate']);

/**
 * Shell code a command runs from its own arguments: `sh -c CODE`, `eval WORDS…`, `trap CODE SIGNAL`, `env -S CODE`,
 * `su -c CODE`, `flock FILE -c CODE`, zsh's `emulate sh -c CODE`, `npx -c CODE`, `git -c core.pager=CODE`, the code an
 * `alias NAME=CODE` stands for, and the command line `watch`, `parallel` and `ssh HOST` hand to a shell.
 */
export function embeddedScripts([program, ...args]: string[], list: ListWords = () => {}): string[] {
  if (SHELLS.has(program)) {
    const script = shellScript(args);
    return script === undefined ? [] : [script];
  }
  if (program === 'eval') return [args.join(' ')];
  if (program === 'trap') return args.filter((a) => a !== '--').slice(0, 1);
  if (program === 'env') return envSplitString(args);
  if (program === 'git') return gitSettingScripts(args);
  if (program === 'alias') return args.filter((a) => a.includes('=')).map((a) => a.slice(a.indexOf('=') + 1));
  if (TAKES_SCRIPT.has(program)) return commandOptionValues(args, '--command');
  const wrapped = wrapperOf([program, ...args]);
  if (!wrapped) return [];
  const { rest, certain } = skipWrapper(wrapped.wrapper, wrapped.args);
  if (wrapped.wrapper === PACKAGE_RUNNER) {
    // `yarn exec 'a b'` gives a shell its words, and no program has a blank in its name.
    const line = /\s/.test(rest[0] ?? '') ? [rest.join(' ')] : [];
    return [...commandOptionValues(wrapped.args, '--call'), ...line];
  }
  if (!wrapped.wrapper.runsScript) return [];
  return certain ? [rest.join(' ')] : suffixes(rest, list).map((words) => words.join(' '));
}

/** The values of `-c CODE`, `-lc CODE`, and with `long` as `--command`, `--command CODE` and `--command=CODE`. */
function commandOptionValues(args: string[], long: string): string[] {
  const values: string[] = [];
  args.forEach((arg, i) => {
    if (/^-[a-zA-Z]*c$/.test(arg) || arg === long) values.push(args[i + 1] ?? '');
    else if (arg.startsWith(`${long}=`)) values.push(arg.slice(long.length + 1));
  });
  return values;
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
  /** Options that take their value as the next argument (`-u root`), or attached (`-uroot`, `--user=root`). */
  valueOptions: string[];
  /** Options that take no value. Any option in neither list makes the reader list every later word as the program. */
  flags: string[];
  /** Arguments between the options and the command (`timeout DURATION cmd`, `ssh HOST cmd`). */
  positionals?: number;
  /** `nice -5`: a number as an option. */
  numericOption?: boolean;
  /** The command is joined and run by a shell (`watch 'a; b'`, `ssh host 'a; b'`), so it is also read as a script. */
  runsScript?: boolean;
}

const wrapper = (valueOptions: string[], flags: string[], extra: Partial<Wrapper> = {}): Wrapper => ({
  valueOptions,
  flags,
  ...extra,
});

/** `npx cmd`, and the other package managers' ways to run a package's program (see PACKAGE_SUBCOMMANDS). */
const PACKAGE_RUNNER = wrapper(
  ['-p', '--package', '-c', '--call', '-w', '--workspace'],
  ['-y', '--yes', '--no', '--no-install', '-q', '--quiet', '--silent', '--workspaces', '--bun'],
);

/** The subcommands that run what follows them as npx does: `npm exec cmd`, `pnpm dlx cmd`. */
const PACKAGE_SUBCOMMANDS = new Map([
  ['npm', ['exec', 'exe', 'x']],
  ['pnpm', ['exec', 'dlx']],
  ['yarn', ['exec', 'dlx']],
  ['bun', ['x']],
]);

/** Commands that run the rest of their arguments as another command. */
const WRAPPERS = new Map<string, Wrapper>([
  [
    'env',
    wrapper(
      ['-u', '--unset', '-C', '--chdir', '-S', '--split-string', '-P', '-L', '-U'],
      ['-', '-i', '--ignore-environment', '-0', '--null', '-v', '--debug'],
    ),
  ],
  ['command', wrapper([], ['-p', '-v', '-V'])],
  ['builtin', wrapper([], [])],
  ['exec', wrapper(['-a'], ['-c', '-l'])],
  ['nohup', wrapper([], [])],
  [
    'time',
    wrapper(
      ['-f', '--format', '-o', '--output'],
      ['-p', '--portability', '-v', '--verbose', '-a', '--append', '-q', '--quiet', '-l'],
    ),
  ],
  ['nice', wrapper(['-n', '--adjustment'], [], { numericOption: true })],
  [
    'sudo',
    wrapper(
      [
        ...['-u', '--user', '-g', '--group', '-h', '--host', '-p', '--prompt', '-C', '--close-from', '-D', '--chdir'],
        ...['-R', '--chroot', '-T', '--command-timeout', '-U', '--other-user', '-r', '--role', '-t', '--type'],
      ],
      [
        ...['-A', '--askpass', '-b', '--background', '-E', '--preserve-env', '-H', '--set-home', '-i', '--login'],
        ...['-K', '--remove-timestamp', '-k', '--reset-timestamp', '-n', '--non-interactive', '-P'],
        ...['--preserve-groups', '-S', '--stdin', '-s', '--shell'],
      ],
    ),
  ],
  [
    'xargs',
    wrapper(
      [
        ...['-I', '-J', '-L', '-n', '-P', '-R', '-S', '-s', '-E', '-d', '-a'],
        ...['--max-lines', '--max-args', '--max-procs', '--max-chars', '--delimiter', '--arg-file'],
      ],
      [
        ...['-0', '--null', '-r', '--no-run-if-empty', '-t', '--verbose', '-p', '--interactive', '-x', '--exit'],
        ...['-o', '--open-tty'],
      ],
    ),
  ],
  [
    'timeout',
    wrapper(['-s', '--signal', '-k', '--kill-after'], ['--preserve-status', '--foreground', '-v', '--verbose'], {
      positionals: 1,
    }),
  ],
  ['stdbuf', wrapper(['-i', '--input', '-o', '--output', '-e', '--error'], [])],
  ['noglob', wrapper([], [])], // zsh precommand modifiers
  ['nocorrect', wrapper([], [])],
  ['-', wrapper([], [])],
  ['repeat', wrapper([], [], { positionals: 1 })], // zsh's loop: `repeat 3 cmd`
  ['busybox', wrapper([], [])], // `busybox rm x` runs its applet rm
  ['setsid', wrapper([], ['-c', '--ctty', '-f', '--fork', '-w', '--wait'])],
  ['doas', wrapper(['-u', '-C'], ['-n', '-s', '-L'])],
  [
    'ionice',
    wrapper(['-c', '--class', '-n', '--classdata', '-p', '--pid', '-P', '--pgid', '-u', '--uid'], ['-t', '--ignore']),
  ],
  ['caffeinate', wrapper(['-t', '-w'], ['-d', '-i', '-m', '-s', '-u'])],
  // An architecture is an option of its own (`arch -arm64 cmd`); one not listed makes every later word a program.
  ['arch', wrapper(['-arch', '-d', '-e'], ['-32', '-64', '-c', '-arm64', '-arm64e', '-x86_64', '-i386'])],
  [
    'xcrun',
    wrapper(
      ['--sdk', '-sdk', '--toolchain', '-toolchain'],
      ['-v', '--verbose', '-l', '--log', '-f', '--find', '-r', '--run', '-n', '--no-cache', '-k', '--kill-cache'],
    ),
  ],
  ['script', wrapper(['-t', '-T', '-c', '--command'], ['-a', '-d', '-e', '-F', '-k', '-q', '-r'], { positionals: 1 })],
  ['sandbox-exec', wrapper(['-f', '-n', '-p', '-D', '-t'], [])],
  ...['npx', 'bunx', 'pnpx'].map((name): [string, Wrapper] => [name, PACKAGE_RUNNER]),
  [
    'watch',
    wrapper(
      ['-n', '--interval', '-q', '--equexit'],
      [
        ...['-d', '--differences', '-t', '--no-title', '-b', '--beep', '-e', '--errexit', '-g', '--chgexit'],
        ...['-c', '--color', '-C', '--no-color', '-x', '--exec', '-p', '--precise', '-w', '--no-wrap', '-r'],
      ],
      { runsScript: true },
    ),
  ],
  [
    'flock',
    wrapper(
      ['-w', '--timeout', '-E', '--conflict-exit-code', '-c', '--command'],
      [
        ...['-s', '--shared', '-x', '-e', '--exclusive', '-u', '--unlock', '-n', '--nb', '--nonblock'],
        ...['-o', '--close', '-F', '--no-fork', '--verbose'],
      ],
      { positionals: 1 },
    ),
  ],
  ['chroot', wrapper(['--userspec', '--groups'], ['--skip-chdir'], { positionals: 1 })],
  ['unbuffer', wrapper([], ['-p'])],
  [
    'parallel',
    wrapper(
      ['-j', '--jobs', '-S', '--sshlogin', '-a', '--arg-file', '--joblog', '-I', '--colsep', '-d', '--delimiter'],
      ['-k', '--keep-order', '-0', '--null', '-q', '--quote', '--dry-run', '-v', '--verbose', '--tag'],
      { runsScript: true },
    ),
  ],
  [
    'ssh',
    wrapper(
      [
        ...['-p', '-i', '-l', '-o', '-F', '-J', '-L', '-R', '-D', '-E', '-b', '-c', '-e', '-m', '-O', '-Q', '-S'],
        ...['-W', '-w', '-B', '-I'],
      ],
      [
        ...['-t', '-tt', '-T', '-A', '-a', '-C', '-f', '-g', '-G', '-k', '-K', '-M', '-N', '-n', '-q', '-s', '-v'],
        ...['-vv', '-vvv', '-V', '-x', '-X', '-Y', '-4', '-6'],
      ],
      { positionals: 1, runsScript: true },
    ),
  ],
]);

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;

/**
 * Whether a command's first word gives a variable its value (`OUT=$PWD/out`), and so names no program: the program, if
 * there is one, is a form of its own (see unwrapCommand). A key with a variable in it doesn't count, since the shell
 * runs what is in that one (`x[$i]=1`).
 */
export const setsVariableFirst = ([word]: string[]): boolean => /^[A-Za-z_]\w*(?:\[[^\]$`]*\])?\+?=/.test(word);

/**
 * GNU tools Homebrew installs with a `g` in front (`grm`, `gfind`), beside macOS's own: those that delete, change or
 * write files, stop processes, or run another command.
 */
const GNU_TOOLS = new Set([
  ...['rm', 'unlink', 'shred', 'chmod', 'chown', 'dd', 'kill', 'cp', 'mv', 'ln', 'install', 'tee', 'sed', 'tar'],
  ...['mkdir', 'touch', 'truncate', 'find', 'xargs', 'env', 'nice', 'nohup', 'timeout', 'stdbuf'],
]);

/** A program's own name: `rm` for `grm`. */
const plainName = (program = '') =>
  program.startsWith('g') && GNU_TOOLS.has(program.slice(1)) ? program.slice(1) : program;

/** Whether a program of this name runs the rest of its words as another command. */
export const isWrapper = (program: string) => WRAPPERS.has(plainName(program));

/** The wrapper a command starts with and the wrapper's arguments, or undefined when it is no wrapper. */
function wrapperOf([program, ...args]: string[]): { wrapper: Wrapper; args: string[] } | undefined {
  const wrapper = WRAPPERS.get(plainName(program));
  if (wrapper) return { wrapper, args };
  const at = args.findIndex((word) => PACKAGE_SUBCOMMANDS.get(program)?.includes(word));
  // Only npm's own options and their values may come first: `npm install x` installs a package called x.
  const leads = (word = '') => word.startsWith('-') || word === 'workspace';
  if (at < 0 || !args.slice(0, at).every((word, i) => leads(word) || leads(args[i - 1]))) return;
  return { wrapper: PACKAGE_RUNNER, args: args.slice(at + 1) };
}

/** Whether a command runs a package's program (`npx cat`, `npm exec cat`), which needn't be the program of that name. */
export const runsPackage = (argv: string[]) => wrapperOf(argv)?.wrapper === PACKAGE_RUNNER;

/**
 * The forms a command takes on its way to the program that really runs: `sudo FOO=1 /bin/rm x` gives
 * `sudo FOO=1 /bin/rm x`, `FOO=1 /bin/rm x` and `rm x`. Each step strips leading `NAME=value` assignments,
 * reduces the program to its basename in lower case, and removes one wrapper with its options. When a wrapper has an
 * option the reader doesn't know (`env -iu X curl`), it can't tell where the command starts, so every later word
 * becomes a form of its own. A GNU tool gets a form with its plain name too (`grm x` gives `rm x`). Deny and ask rules
 * are matched against every form.
 */
export function unwrapCommand(argv: string[], list: ListWords = () => {}): string[][] {
  const forms = [argv];
  let rest = argv;
  // Each round removes a wrapper's name, so the line's length bounds the rounds.
  for (let rounds = argv.join(' ').length + 1; rounds > 0 && rest.length; rounds--) {
    list(rest.length);
    rest = addProgram(forms, rest);
    const wrapped = wrapperOf(rest);
    if (!wrapped) break;
    const skipped = skipWrapper(wrapped.wrapper, wrapped.args);
    if (!skipped.certain) {
      for (const suffix of suffixes(skipped.rest, list)) addProgram(forms, suffix);
      break;
    }
    rest = skipped.rest;
    addForm(forms, rest);
  }
  return forms.filter((form) => form.length > 0);
}

/**
 * What a wrapper written as `argv` runs, split from the wrapper's own options and positional arguments: for
 * `timeout -s KILL 30 npm test`, `own` is `-s KILL 30` and `command` is `npm test`. Undefined when the first word is
 * no wrapper, an option is one the reader doesn't know (it can't tell where the command starts), or no command
 * follows.
 */
export function wrappedCommand(argv: string[]): { own: string[]; command: string[] } | undefined {
  const wrapped = wrapperOf(argv);
  if (!wrapped) return undefined;
  const { rest, certain } = skipWrapper(wrapped.wrapper, wrapped.args);
  if (!certain || !rest.length) return undefined;
  return { own: argv.slice(1, argv.length - rest.length), command: rest };
}

/** Told how many words are about to be listed; throws when that is too many (see LISTED_WORDS). */
type ListWords = (words: number) => void;

/** `[a, b, c]` → `[a, b, c]`, `[b, c]`, `[c]`. */
function suffixes(words: string[], list: ListWords): string[][] {
  list((words.length * (words.length + 1)) / 2);
  return words.map((_, i) => words.slice(i));
}

function addForm(forms: string[][], form: string[]) {
  const same = (other: string[]) => other.length === form.length && other.every((word, i) => word === form[i]);
  if (!forms.some(same)) forms.push(form);
}

/** Adds the command with its program first (programFirst), and by its plain name, which is the form it returns. */
function addProgram(forms: string[][], argv: string[]): string[] {
  const named = programFirst(argv);
  addForm(forms, named);
  if (!named.length) return named;
  const plain = [plainName(named[0]), ...named.slice(1)];
  addForm(forms, plain);
  return plain;
}

/**
 * Drops leading assignments and reserved words (`time ! rm x`, `repeat 2 do rm x`), expands braces in the program name
 * and reduces it to its basename.
 */
function programFirst(argv: string[]): string[] {
  const start = argv.findIndex((word) => !ASSIGNMENT.test(word) && !KEYWORDS.has(word));
  if (start < 0) return [];
  const [program, ...args] = argv.slice(start);
  const [first, ...extra] = expandBraces(program) ?? [program];
  return [basename(first), ...extra, ...args];
}

/**
 * `/bin/rm` → `rm`; zsh's `=rm` → `rm`; `RM` and `/BIN/Rm` → `rm`. The Mac's volume is case-insensitive, so the shell
 * finds /bin/rm for `RM`, and a name in capitals would otherwise match no danger pattern, wrapper or deny rule (#193).
 * Only the program word is lower-cased: arguments are paths and patterns, and stay as typed.
 */
const basename = (program: string) => (program.replace(/^=/, '').split('/').at(-1) || program).toLowerCase();

/**
 * The command after a wrapper's options (`-u root`, `-n5`, `--signal=KILL`, `--`) and positional arguments.
 * `certain` is false when an option is in neither of the wrapper's lists (a cluster like `-iu`, or one quail doesn't
 * know), and `rest` then starts at that option.
 */
function skipWrapper(wrapper: Wrapper, args: string[]): { rest: string[]; certain: boolean } {
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) {
    const option = args[i];
    if (option === '--') {
      i++;
      break;
    }
    const name = option.startsWith('--') ? option.split('=')[0] : option;
    if (wrapper.valueOptions.includes(option)) i += 2;
    else if (
      option.startsWith('--') &&
      option.includes('=') &&
      [...wrapper.valueOptions, ...wrapper.flags].includes(name)
    )
      i++;
    else if (!option.startsWith('--') && wrapper.valueOptions.includes(option.slice(0, 2)))
      i++; // `-n5`, `-oL`
    else if (wrapper.flags.includes(option) || (wrapper.numericOption && /^-\d+$/.test(option))) i++;
    else return { rest: args.slice(i), certain: false };
  }
  return { rest: args.slice(i + (wrapper.positionals ?? 0)), certain: true };
}
