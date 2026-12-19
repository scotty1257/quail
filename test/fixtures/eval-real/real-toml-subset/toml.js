/** A parser for the subset of TOML 1.0 that README.md describes. */

/** A document that isn't valid TOML; `line` is the 1-based line of the problem. */
export class TomlError extends Error {
  constructor(message, line) {
    super(`line ${line}: ${message}`);
    this.name = 'TomlError';
    this.line = line;
  }
}

const BARE_KEY = /[A-Za-z0-9_-]/;
const ESCAPES = { n: '\n', t: '\t', '"': '"', '\\': '\\' };

/** Parse a TOML document into plain objects and arrays. */
export function parse(text) {
  return new Parser(text).document();
}

class Parser {
  constructor(text) {
    this.src = text;
    this.i = 0;
    this.line = 1;
    this.root = {};
    // Tables declared by a [header] or created by dotted keys: a second [header] for one is an error.
    this.declared = new WeakSet([this.root]);
    // Inline tables and arrays written as values: nothing may add to them later.
    this.frozen = new WeakSet();
    // Arrays made by [[headers]]: a header path through one goes into its last table.
    this.arrayTables = new WeakSet();
  }

  fail(message, line = this.line) {
    throw new TomlError(message, line);
  }

  peek(n = 0) {
    return this.src[this.i + n];
  }

  startsWith(s) {
    return this.src.startsWith(s, this.i);
  }

  next() {
    const c = this.src[this.i++];
    if (c === '\n') this.line++;
    return c;
  }

  skipSpaces() {
    while (this.peek() === ' ' || this.peek() === '\t') this.i++;
  }

  skipComment() {
    if (this.peek() !== '#') return;
    while (this.i < this.src.length && this.peek() !== '\n') this.i++;
  }

  /** Spaces, newlines and comments, as allowed between the values of an array. */
  skipBlank() {
    for (;;) {
      this.skipSpaces();
      this.skipComment();
      if (this.peek() === '\n') this.next();
      else if (this.startsWith('\r\n')) {
        this.i++;
        this.next();
      } else return;
    }
  }

  /** The end of a line: only spaces and a comment may follow what was on it. */
  endOfLine() {
    this.skipSpaces();
    this.skipComment();
    if (this.i >= this.src.length) return;
    if (this.startsWith('\r\n')) this.i++;
    if (this.peek() !== '\n') this.fail(`unexpected ${JSON.stringify(this.peek())} after the value`);
    this.next();
  }

  document() {
    let table = this.root;
    while (this.i < this.src.length) {
      this.skipBlank();
      if (this.i >= this.src.length) break;
      if (this.startsWith('[[')) table = this.arrayTableHeader();
      else if (this.peek() === '[') table = this.tableHeader();
      else this.keyValue(table);
      this.endOfLine();
    }
    return this.root;
  }

  tableHeader() {
    const line = this.line;
    this.i++;
    const path = this.keyPath();
    if (this.peek() !== ']') this.fail('expected ] to close the table header');
    this.i++;
    const parent = this.walk(path.slice(0, -1), line);
    const last = path.at(-1);
    if (!Object.hasOwn(parent, last)) {
      const table = {};
      parent[last] = table;
      this.declared.add(table);
      return table;
    }
    const table = parent[last];
    if (!this.isOpenTable(table)) this.fail(`${path.join('.')} already holds a value`, line);
    if (this.declared.has(table)) this.fail(`table [${path.join('.')}] is defined twice`, line);
    this.declared.add(table);
    return table;
  }

  arrayTableHeader() {
    const line = this.line;
    this.i += 2;
    const path = this.keyPath();
    if (!this.startsWith(']]')) this.fail('expected ]] to close the array of tables header');
    this.i += 2;
    const parent = this.walk(path.slice(0, -1), line);
    const last = path.at(-1);
    if (!Object.hasOwn(parent, last)) {
      parent[last] = [];
      this.arrayTables.add(parent[last]);
    }
    const array = parent[last];
    if (!this.arrayTables.has(array)) this.fail(`${path.join('.')} is not an array of tables`, line);
    const table = {};
    array.push(table);
    this.declared.add(table);
    return table;
  }

  /** Whether `value` is a table that more keys may go into. */
  isOpenTable(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value) && !this.frozen.has(value);
  }

  /** Follow a header's path from the root, creating missing tables and entering the last table of arrays of tables. */
  walk(path, line) {
    let table = this.root;
    for (const key of path) {
      if (!Object.hasOwn(table, key)) table[key] = {};
      let value = table[key];
      if (this.arrayTables.has(value)) value = value.at(-1);
      if (!this.isOpenTable(value)) this.fail(`${key} already holds a value`, line);
      table = value;
    }
    return table;
  }

  keyValue(table) {
    const line = this.line;
    const path = this.keyPath();
    if (this.peek() !== '=') this.fail('expected = after the key');
    this.i++;
    this.skipSpaces();
    const value = this.value();
    this.assign(table, path, value, line);
  }

  /** Put `value` at the dotted `path` under `table`, creating the tables on the way. */
  assign(table, path, value, line) {
    for (const key of path.slice(0, -1)) {
      if (!Object.hasOwn(table, key)) {
        table[key] = {};
        this.declared.add(table[key]);
      }
      if (!this.isOpenTable(table[key])) this.fail(`${key} already holds a value`, line);
      table = table[key];
    }
    const last = path.at(-1);
    if (Object.hasOwn(table, last)) this.fail(`${path.join('.')} is defined twice`, line);
    table[last] = value;
  }

  keyPath() {
    const path = [];
    for (;;) {
      this.skipSpaces();
      path.push(this.simpleKey());
      this.skipSpaces();
      if (this.peek() !== '.') return path;
      this.i++;
    }
  }

  simpleKey() {
    if (this.peek() === '"') return this.basicString();
    if (this.peek() === "'") return this.literalString();
    const start = this.i;
    while (this.i < this.src.length && BARE_KEY.test(this.peek())) this.i++;
    if (this.i === start) this.fail(this.atLineEnd() ? 'expected a key' : `unexpected ${JSON.stringify(this.peek())}`);
    return this.src.slice(start, this.i);
  }

  atLineEnd() {
    const c = this.peek();
    return c === undefined || c === '\n' || c === '\r' || c === '#';
  }

  value() {
    const c = this.peek();
    if (this.atLineEnd()) this.fail('missing value');
    if (this.startsWith('"""')) return this.multilineString();
    if (c === '"') return this.basicString();
    if (c === "'") return this.literalString();
    if (c === '[') return this.array();
    if (c === '{') return this.inlineTable();
    return this.scalar();
  }

  basicString() {
    const line = this.line;
    this.i++;
    let out = '';
    for (;;) {
      const c = this.peek();
      if (c === undefined || c === '\n') this.fail('unterminated string', line);
      this.i++;
      if (c === '"') return out;
      out += c === '\\' ? this.escape() : c;
    }
  }

  multilineString() {
    const line = this.line;
    this.i += 3;
    if (this.startsWith('\r\n')) this.i++;
    if (this.peek() === '\n') this.next();
    let out = '';
    for (;;) {
      if (this.i >= this.src.length) this.fail('unterminated string', line);
      if (this.startsWith('"""')) {
        this.i += 3;
        return out;
      }
      const c = this.next();
      out += c === '\\' ? this.escape() : c;
    }
  }

  escape() {
    const c = this.peek();
    if (c in ESCAPES) {
      this.i++;
      return ESCAPES[c];
    }
    if (c === 'u') {
      const hex = this.src.slice(this.i + 1, this.i + 5);
      if (!/^[0-9A-Fa-f]{4}$/.test(hex)) this.fail('\\u needs four hex digits');
      this.i += 5;
      return String.fromCodePoint(Number.parseInt(hex, 16));
    }
    this.fail(`unknown escape \\${c ?? ''}`);
  }

  literalString() {
    const line = this.line;
    const end = this.src.indexOf("'", this.i + 1);
    const newline = this.src.indexOf('\n', this.i + 1);
    if (end < 0 || (newline >= 0 && newline < end)) this.fail('unterminated string', line);
    const out = this.src.slice(this.i + 1, end);
    this.i = end + 1;
    return out;
  }

  array() {
    this.i++;
    const out = [];
    for (;;) {
      this.skipBlank();
      if (this.peek() === ']') break;
      out.push(this.value());
      this.skipBlank();
      if (this.peek() === ',') this.i++;
      else if (this.peek() === ']') break;
      else this.fail('expected , or ] in the array');
    }
    this.i++;
    this.frozen.add(out);
    return out;
  }

  inlineTable() {
    const line = this.line;
    this.i++;
    const out = {};
    this.skipSpaces();
    if (this.peek() === '}') {
      this.i++;
      this.frozen.add(out);
      return out;
    }
    for (;;) {
      const path = this.keyPath();
      if (this.peek() !== '=') this.fail('expected = after the key');
      this.i++;
      this.skipSpaces();
      this.assign(out, path, this.value(), line);
      this.skipSpaces();
      if (this.peek() === ',') this.i++;
      else if (this.peek() === '}') break;
      else this.fail('expected , or } in the inline table');
    }
    this.i++;
    this.frozen.add(out);
    return out;
  }

  scalar() {
    const start = this.i;
    while (this.i < this.src.length && /[0-9A-Za-z_+.-]/.test(this.peek())) this.i++;
    const token = this.src.slice(start, this.i);
    if (token === 'true') return true;
    if (token === 'false') return false;
    const digits = token.replaceAll('_', '');
    if (/^0x[0-9A-Fa-f](_?[0-9A-Fa-f])*$/.test(token)) return Number.parseInt(digits.slice(2), 16);
    if (/^0o[0-7](_?[0-7])*$/.test(token)) return Number.parseInt(digits.slice(2), 8);
    if (/^0b[01](_?[01])*$/.test(token)) return Number.parseInt(digits.slice(2), 2);
    if (/^[+-]?(0|[1-9](_?\d)*)$/.test(token)) return Number(digits);
    if (/^[+-]?(0|[1-9](_?\d)*)(\.\d(_?\d)*)?([eE][+-]?\d(_?\d)*)?$/.test(token)) return Number(digits);
    this.fail(token ? `invalid value ${token}` : `unexpected ${JSON.stringify(this.peek())}`);
  }
}
