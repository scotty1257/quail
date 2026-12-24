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
  /** Every redirection, nested ones included. */
  redirects: Redirect[];
  /**
   * Some command on the line, at any level, is given input by the line itself: a pipe into it (`x | node`), or a
   * redirection or here-doc that reads (`< file`, `<<EOF`, `<<< text`, `<&3`). run_command gives a command no input of
   * its own, so this is the only way an interpreter with no script gets code to run. True when the line can't be read.
   */
  feedsInput: boolean;
  /** What rules and danger patterns are matched against: the whole line, then each command as written and as words. */
  texts: string[];
}

/** How deep substitutions and nested scripts may go before the reader gives up and calls the line opaque. */
const MAX_DEPTH = 8;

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
  const seen = new Set(redirects.map((r) => JSON.stringify(r)));
  return shellLine(line, {
    ...literal,
    opaque: literal.opaque || aware.opaque,
    opaqueOther: literal.opaqueOther || aware.opaqueOther,
    found: {
      ...literal.found,
      commands: [...commands, ...aware.found.commands.map((c) => ({ ...c, invocation: c.invocation + invocations }))],
      redirects: [...redirects, ...aware.found.redirects.filter((r) => !seen.has(JSON.stringify(r)))],
      feedsInput: literal.found.feedsInput || aware.found.feedsInput,
    },
  });
}

/** What one reading of a line gives. */
interface Reading {
  statements: Statement[];
  opaque: boolean;
  opaqueOther: boolean;
  connectors: string[];
  found: Found;
}

/** One reading of a line; `literal` takes `#` and here-doc bodies as ordinary text. */
function readLine(line: string, literal: boolean): Reading {
  const found: Found = { commands: [], redirects: [], invocations: 0, feedsInput: false, literal, diverged: false };
  try {
    const reader = new Reader(line, 0, 0, found);
    reader.read();
    const { statements, opaque, opaqueOther, connectors } = reader;
    return { statements, opaque, opaqueOther, connectors: [...connectors], found };
  } catch (e) {
    if (!(e instanceof TooDeep)) throw e;
    found.feedsInput = true;
    return { statements: [], opaque: true, opaqueOther: true, connectors: [], found };
  }
}

function shellLine(line: string, { found, ...reading }: Reading): ShellLine {
  const texts = new Set([line.trim()]);
  for (const c of found.commands) texts.add(c.raw).add(c.argv.join(' '));
  const { commands, redirects, feedsInput } = found;
  return { ...reading, commands, redirects, feedsInput, texts: [...texts] };
}

// ── reading a line ──────────────────────────────────────────────────────────

class TooDeep extends Error {}

/** What the readers of every level of a line add to. */
interface Found {
  commands: Command[];
  redirects: Redirect[];
  invocations: number;
  feedsInput: boolean;
  /** Take `#` and here-doc bodies as ordinary text (see parseShellLine). */
  literal: boolean;
  /** This reading met a comment or a here-doc, so it differs from the literal one. */
  diverged: boolean;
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
/**
 * What a `#` must follow to start a comment. Not `\r`: the reader ends a word there, but the shell takes it as part of
 * the word, so what comes after a `\r#` still runs.
 */
const BEFORE_COMMENT = new Set([...BLANKS, '\n', ';', '&', '|', '(', ')', '<', '>']);
/** Reserved words of control flow and grouping. The command after one still runs, so the reader skips them. */
const KEYWORDS = new Set([
  ...['if', 'then', 'elif', 'else', 'fi', 'while', 'until', 'for', 'do', 'done', 'case', 'esac'],
  ...['select', 'function', 'coproc', '!', '{', '}'],
]);
const GLOB = new Set(['*', '?', '[']);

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
  /** Where the current statement's text starts and ends. */
  private from = -1;
  private to = -1;
  /** The next word is the file of this redirection operator. */
  private redirectTarget: string | undefined;
  /** The statement being read has a word with an expansion in it. */
  private unresolved = false;
  /** The word being read has an expansion in it. */
  private wordExpands = false;
  private parens = 0;
  /** Set inside `((…))` to the parenthesis depth outside it: `<<` there is a shift, not a here-doc. */
  private arithmetic: number | undefined;
  /** The here-docs opened on this line, in order. */
  private hereDocs: HereDoc[] = [];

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
        this.endStatement();
        if (c === '(' && s[this.i - 1] === '(') this.arithmetic ??= this.parens - 1;
        this.parens = Math.max(0, this.parens + (c === '(' ? 1 : -1));
        if (this.arithmetic !== undefined && this.parens <= this.arithmetic) this.arithmetic = undefined;
        this.i++;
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
        this.redirectTarget = redirection;
        this.i += redirection.length;
        continue;
      }
      const separator = operatorAt(s, this.i, SEPARATORS);
      if (separator) {
        if (separator === '|' || separator === '|&') this.found.feedsInput = true;
        this.endStatement();
        this.pending = separator;
        this.i += separator.length;
        if (separator === '\n') this.readHereDocs();
        continue;
      }
      this.addWord(this.readWord());
    }
    if (this.inSubstitution) this.markOpaque(); // never closed
    this.endStatement();
    return this.i;
  }

  /** Whether the `#` here starts a comment. Not in `((…))`, where it can be a number's base. */
  private startsComment(): boolean {
    if (this.found.literal || this.arithmetic !== undefined) return false;
    return this.i === 0 || BEFORE_COMMENT.has(this.src[this.i - 1]);
  }

  /**
   * Moves to the newline that ends a comment, so a quote inside it can't swallow the lines after. The line stays
   * opaque, so no allow rule covers it.
   */
  private skipComment() {
    this.markOpaque();
    this.found.diverged = true;
    const newline = this.src.indexOf('\n', this.i);
    this.i = newline < 0 ? this.src.length : newline;
  }

  /**
   * Skips the bodies of the here-docs opened on the line that just ended, so a quote in one can't swallow the commands
   * after it. Each body is still read as a script of its own, for `sh <<EOF`, and for a `<<` that was not a here-doc
   * after all: no line goes unread. A body nothing ends is left to be read as the lines that follow.
   */
  private readHereDocs() {
    for (const doc of this.hereDocs.splice(0)) {
      const found = hereDocBody(this.src, this.i, doc);
      if (!found) return;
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
        this.found.redirects.push({ operator, target: w.text, unresolved: w.expands, fd: this.fd });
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
      this.endStatement();
      return;
    }
    const commandPosition = this.argv.every((word) => ASSIGNMENT.test(word));
    if (commandPosition && !w.quoted && KEYWORDS.has(w.text)) {
      this.markOpaque();
      return;
    }
    // A glob can pick the program, or expand into options when a file is named like `-rf` or `--pre=x`.
    if (w.glob && (commandPosition || w.globAtStart || w.text.startsWith('-'))) this.markOpaque();
    this.touch(w.start, w.end);
    this.argv.push(w.text);
    if (w.expands) this.unresolved = true;
  }

  private touch(start: number, end: number) {
    if (this.from < 0) this.from = start;
    this.to = end;
  }

  private endStatement() {
    if (this.argv.length) {
      const raw = this.src.slice(this.from, this.to).trim();
      const statement: Statement = { argv: this.argv, raw, ...(this.unresolved && { unresolved: true }) };
      this.statements.push(statement);
      if (this.pending !== undefined) this.connectors.push(this.pending);
      this.pending = undefined;
      collect(statement, this.depth, this.found);
    }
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
    while (this.i < s.length && !WORD_END.has(s[this.i])) {
      const c = s[this.i];
      if (c === '\\') this.readEscape(w);
      else if (c === "'") this.readSingleQuoted(w);
      else if (c === '"') this.readDoubleQuoted(w);
      else if (c === '`') w.text += this.readBackticks();
      else if (c === '$' && s[this.i + 1] === "'") this.readAnsiC(w);
      else if (c === '$' && s[this.i + 1] === '"') {
        this.markOpaque(); // `$"…"` is translated through the locale, so what runs may differ
        this.i++;
        this.readDoubleQuoted(w);
      } else if (c === '$') w.text += this.readDollar();
      else {
        if (GLOB.has(c)) {
          w.globAtStart ||= w.text === '';
          w.glob = true;
        }
        // Brace expansion and groups, or a `#` after a `\r`, which the shell reads differently.
        if (c === '{' || c === '}' || (c === '#' && this.i === w.start)) this.markOpaque();
        w.text += c;
        this.i++;
      }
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
    this.markOpaque();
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
    else this.markOpaque(); // unbalanced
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
function collect(statement: Statement, depth: number, found: Found) {
  if (depth > MAX_DEPTH) throw new TooDeep();
  const invocation = found.invocations++;
  const expanded = expandWords(statement.argv);
  const unresolved = statement.unresolved || expanded === undefined;
  const variants = [statement.argv];
  if (expanded && expanded.join('\0') !== statement.argv.join('\0')) variants.push(expanded);
  for (const variant of variants)
    for (const argv of unwrapCommand(variant)) {
      found.commands.push({ argv, raw: statement.raw, invocation, ...(unresolved && { unresolved: true }) });
      for (const code of embeddedScripts(argv)) readScript(code, depth + 1, found);
      for (const inner of findExecCommands(argv))
        collect({ argv: inner, raw: statement.raw, unresolved }, depth + 1, found);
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

/**
 * Shell code a command runs from its own arguments: `sh -c CODE`, `eval WORDS…`, `trap CODE SIGNAL`, `env -S CODE`,
 * `su -c CODE`, `flock FILE -c CODE`, and the command line `watch`, `parallel` and `ssh HOST` hand to a shell.
 */
export function embeddedScripts([program, ...args]: string[]): string[] {
  if (SHELLS.has(program)) {
    const script = shellScript(args);
    return script === undefined ? [] : [script];
  }
  if (program === 'eval') return [args.join(' ')];
  if (program === 'trap') return args.filter((a) => a !== '--').slice(0, 1);
  if (program === 'env') return envSplitString(args);
  if (program === 'su' || program === 'flock') return commandOptionValues(args);
  const wrapper = WRAPPERS.get(program);
  if (!wrapper?.runsScript) return [];
  const { rest, certain } = skipWrapper(wrapper, args);
  return certain ? [rest.join(' ')] : suffixes(rest).map((words) => words.join(' '));
}

/** The values of `-c CODE`, `-lc CODE`, `--command CODE` and `--command=CODE`. */
function commandOptionValues(args: string[]): string[] {
  const values: string[] = [];
  args.forEach((arg, i) => {
    if (/^-[a-zA-Z]*c$/.test(arg) || arg === '--command') values.push(args[i + 1] ?? '');
    else if (arg.startsWith('--command=')) values.push(arg.slice('--command='.length));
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
  ['busybox', wrapper([], [])], // `busybox rm x` runs its applet rm
  ['setsid', wrapper([], ['-c', '--ctty', '-f', '--fork', '-w', '--wait'])],
  ['doas', wrapper(['-u', '-C'], ['-n', '-s', '-L'])],
  [
    'ionice',
    wrapper(['-c', '--class', '-n', '--classdata', '-p', '--pid', '-P', '--pgid', '-u', '--uid'], ['-t', '--ignore']),
  ],
  ['caffeinate', wrapper(['-t', '-w'], ['-d', '-i', '-m', '-s', '-u'])],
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
 * The forms a command takes on its way to the program that really runs: `sudo FOO=1 /bin/rm x` gives
 * `sudo FOO=1 /bin/rm x`, `FOO=1 /bin/rm x` and `rm x`. Each step strips leading `NAME=value` assignments,
 * reduces the program to its basename in lower case, and removes one wrapper with its options. When a wrapper has an option the
 * reader doesn't know (`env -iu X curl`), it can't tell where the command starts, so every later word becomes a
 * form of its own. Deny and ask rules are matched against every form.
 */
export function unwrapCommand(argv: string[]): string[][] {
  const forms = [argv];
  let rest = argv;
  // Each round removes a wrapper's name, so the line's length bounds the rounds.
  for (let rounds = argv.join(' ').length + 1; rounds > 0 && rest.length; rounds--) {
    rest = programFirst(rest);
    addForm(forms, rest);
    const wrapper = WRAPPERS.get(rest[0]);
    if (!wrapper) break;
    const skipped = skipWrapper(wrapper, rest.slice(1));
    if (!skipped.certain) {
      for (const suffix of suffixes(skipped.rest)) addForm(forms, programFirst(suffix));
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
  const wrapper = WRAPPERS.get(argv[0]);
  if (!wrapper) return undefined;
  const { rest, certain } = skipWrapper(wrapper, argv.slice(1));
  if (!certain || !rest.length) return undefined;
  return { own: argv.slice(1, argv.length - rest.length), command: rest };
}

/** `[a, b, c]` → `[a, b, c]`, `[b, c]`, `[c]`. */
const suffixes = (words: string[]) => words.map((_, i) => words.slice(i));

function addForm(forms: string[][], form: string[]) {
  if (!forms.some((f) => f.join('\0') === form.join('\0'))) forms.push(form);
}

/** Drops leading assignments, expands braces in the program name and reduces it to its basename. */
function programFirst(argv: string[]): string[] {
  const start = argv.findIndex((word) => !ASSIGNMENT.test(word));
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
