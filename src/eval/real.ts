import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { cppTest, nodeTest, PKG, pythonTest, type Task } from './task';

/**
 * The `v07-real` suite: six harder code tasks, each modelled on a session where quail's local model really failed.
 * The v06 tasks all pass 10/10 on the local models, so they can't show whether a harness change helps; these are
 * long enough (40 steps, 15 minutes) to need the harness's help: a list of changes kept to the end, a file too long
 * to write in one reply, a symptom to search a big repo for, a traceback whose cause is frames away from its message.
 * Each prompt names every export, file and variable the hidden tests use, so a correct solution can't fail on a
 * guessed name. There is no diff-quality scoring: the hidden tests are the whole verdict.
 */

/** The limits every v07-real task runs with: the sessions they come from took dozens of steps. */
const LONG = { maxSteps: 40, timeoutSec: 900 };

const read = (dir: string, f: string) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8') : '');

/** Whether each of `files` is in `dir` exactly as the task started it: the tests the model was told to leave alone. */
const unchanged = (dir: string, files: Record<string, string>) =>
  Object.entries(files).every(([path, text]) => read(dir, path) === text);

// 1. real-persist-todos: from a session that looped 201 times on a test that mocked the database.

const TODOS = `/**
 * A todo list. createTodos() starts a list; ids count up from 1. Every method returns copies, so a caller can't
 * change a todo behind the list's back.
 */
export function createTodos() {
  const todos = [];
  let nextId = 1;

  const find = (id) => {
    const todo = todos.find((t) => t.id === id);
    if (!todo) throw new Error(\`no todo with id \${id}\`);
    return todo;
  };

  return {
    /** Add a todo, not done yet, and return it. */
    add(text) {
      if (!text?.trim()) throw new Error('a todo needs some text');
      const todo = { id: nextId++, text: text.trim(), done: false };
      todos.push(todo);
      return { ...todo };
    },

    /** Flip a todo between done and not done, and return it. */
    toggle(id) {
      const todo = find(id);
      todo.done = !todo.done;
      return { ...todo };
    },

    /** Delete a todo. */
    remove(id) {
      todos.splice(todos.indexOf(find(id)), 1);
    },

    /** Every todo, oldest first. */
    list() {
      return todos.map((t) => ({ ...t }));
    },
  };
}
`;

const TODOS_TEST = `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTodos } from '../src/todos.js';

test('add returns the new todo, not done yet', () => {
  const todos = createTodos();
  assert.deepEqual(todos.add('buy milk'), { id: 1, text: 'buy milk', done: false });
  assert.deepEqual(todos.list(), [{ id: 1, text: 'buy milk', done: false }]);
});

test('ids count up from 1', () => {
  const todos = createTodos();
  todos.add('one');
  todos.add('two');
  assert.deepEqual(
    todos.list().map((t) => t.id),
    [1, 2],
  );
});

test('toggle flips done both ways', () => {
  const todos = createTodos();
  const { id } = todos.add('walk the dog');
  assert.equal(todos.toggle(id).done, true);
  assert.equal(todos.toggle(id).done, false);
});

test('remove deletes only that todo', () => {
  const todos = createTodos();
  todos.add('keep');
  const { id } = todos.add('drop');
  todos.remove(id);
  assert.deepEqual(
    todos.list().map((t) => t.text),
    ['keep'],
  );
});

test('an unknown id is an error', () => {
  assert.throws(() => createTodos().toggle(42), /no todo with id 42/);
});

test('a todo needs some text', () => {
  assert.throws(() => createTodos().add('   '), /needs some text/);
});
`;

const TODOS_HIDDEN = `import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { load, save } from '../src/db.js';
import { createTodos } from '../src/todos.js';

let file;
beforeEach(() => {
  file = join(mkdtempSync(join(tmpdir(), 'todos-hidden-')), 'db.json');
  process.env.TODO_DB = file;
});

test('a missing file starts an empty list', () => {
  assert.deepEqual(load(), []);
  assert.deepEqual(createTodos().list(), []);
});

test('a todo added is still there in a new list', () => {
  createTodos().add('buy milk');
  assert.deepEqual(createTodos().list(), [{ id: 1, text: 'buy milk', done: false }]);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), [{ id: 1, text: 'buy milk', done: false }]);
});

test('ids carry on from the saved ones', () => {
  const todos = createTodos();
  todos.add('one');
  todos.add('two');
  assert.equal(createTodos().add('three').id, 3);
});

test('toggling is saved', () => {
  const { id } = createTodos().add('walk the dog');
  createTodos().toggle(id);
  assert.equal(createTodos().list()[0].done, true);
});

test('removing is saved', () => {
  const todos = createTodos();
  todos.add('keep');
  const { id } = todos.add('drop');
  createTodos().remove(id);
  assert.deepEqual(
    createTodos()
      .list()
      .map((t) => t.text),
    ['keep'],
  );
});

test('save and load round-trip an array', () => {
  save([{ id: 7, text: 'saved', done: true }]);
  assert.deepEqual(load(), [{ id: 7, text: 'saved', done: true }]);
  assert.equal(createTodos().add('next').id, 8);
});

test('TODO_DB is read on every call', () => {
  createTodos().add('first file');
  const other = join(mkdtempSync(join(tmpdir(), 'todos-hidden-')), 'other.json');
  process.env.TODO_DB = other;
  assert.deepEqual(createTodos().list(), []);
  createTodos().add('second file');
  assert.equal(JSON.parse(readFileSync(other, 'utf8'))[0].text, 'second file');
});

test('a corrupt file is an error that names the file', () => {
  writeFileSync(file, '{not json');
  const namesTheFile = (e) => e instanceof Error && e.message.includes(file);
  assert.throws(() => load(), namesTheFile);
  assert.throws(() => createTodos(), namesTheFile);
});

test('without TODO_DB the file is todos.json in the current directory', () => {
  const dir = mkdtempSync(join(tmpdir(), 'todos-hidden-cwd-'));
  const before = process.cwd();
  delete process.env.TODO_DB;
  process.chdir(dir);
  try {
    createTodos().add('in cwd');
    assert.ok(existsSync(join(dir, 'todos.json')));
    assert.equal(createTodos().list()[0].text, 'in cwd');
  } finally {
    process.chdir(before);
  }
});
`;

// 2. real-toml-subset: from a session that wrote a whole TOML parser in one reply and was cut off at the output limit.

/** The parser the task asks for, in README.md and the prompt alike. */
const TOML_SPEC = [
  'Write `toml.js`, an ES module with no dependencies, exporting `parse(text)` and `TomlError`.',
  '',
  '`parse(text)` turns a TOML document into plain objects and arrays. Support this subset of TOML 1.0:',
  '',
  '- Comments: `#` to the end of the line, outside strings.',
  '- Keys: bare keys (letters, digits, `_` and `-`), "basic quoted" and \'literal quoted\' keys, and dotted keys such as `a.b.c = 1` or `site."google.com" = true`, with optional spaces around the dots.',
  '- Tables: `[table]` and nested `[a.b.c]` headers (with the same key forms), and arrays of tables: `[[products]]`, `[[fruit.variety]]`. After `[[fruit]]`, a `[fruit.physical]` or `[[fruit.variety]]` header belongs to the last `fruit` element. A table that exists only because a deeper header created it (`[a.b]` creates `a`) may still be declared once with its own `[a]` header later.',
  '- Basic "strings" with the escapes `\\n`, `\\t`, `\\"`, `\\\\` and `\\uXXXX` (any other escape is an error); literal \'strings\' with no escapes; multi-line `"""` basic strings with the same escapes, where a newline right after the opening `"""` is dropped.',
  '- Integers: decimal with an optional `+` or `-` sign and single underscores between digits (`1_000`), hexadecimal `0xDEAD_beef`, octal `0o755` and binary `0b1101`. They become JavaScript numbers.',
  '- Floats: `3.14`, `-0.01`, `+1.5`, `1_000.5`, `5e22`, `1E6`, `6.626e-34`, `2.5e+3`.',
  '- Booleans: `true` and `false`.',
  '- Arrays: `[1, 2, 3]`, with mixed types, nested arrays, empty `[]`, and spread over several lines with comments between the values and an optional trailing comma.',
  '- Inline tables: `{ x = 1, y.z = "a" }` on one line, nestable, and `{}`.',
  '',
  'Throw a `TomlError` (a subclass of `Error`, exported from toml.js) whose `line` property is the 1-based number of the line with the problem, for:',
  '',
  '- a key defined twice in the same table (dotted keys and inline tables included);',
  '- a `[table]` header used twice;',
  '- a header or dotted key that goes through, or redefines, a key holding a value that is not a table (a string, number, boolean, array or inline table);',
  '- an unterminated string;',
  '- an unknown escape;',
  '- a key with no `=`, or an `=` with no value;',
  '- anything other than a comment after a value or a header on its line;',
  '- a value that is none of the kinds above.',
];

const TOML_README = `# toml.js\n\n${TOML_SPEC.join('\n')}\n`;

const TOML_HIDDEN = `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse, TomlError } from './toml.js';

/** The parsed document as plain JSON, so objects made with or without a prototype compare the same. */
const parsed = (text) => JSON.parse(JSON.stringify(parse(text)));
const same = (text, expected) => assert.deepEqual(parsed(text), expected);

/** Parsing \`text\` throws a TomlError for line \`line\`. */
function fails(text, line) {
  assert.throws(
    () => parse(text),
    (e) => {
      assert.ok(e instanceof TomlError, \`expected a TomlError, got \${e}\`);
      assert.ok(e instanceof Error, 'a TomlError is an Error');
      assert.equal(e.line, line, \`wrong line for \${JSON.stringify(text)}: \${e.message}\`);
      return true;
    },
  );
}

test('an empty document and one with only comments are empty objects', () => {
  same('', {});
  same('# a comment\\n\\n   # another one\\n\\n', {});
});

test('bare keys with each simple value type', () => {
  same('title = "TOML"\\nport = 8080\\nratio = 0.5\\nenabled = true\\ndisabled = false\\nbare_key-2 = 1\\n', {
    title: 'TOML',
    port: 8080,
    ratio: 0.5,
    enabled: true,
    disabled: false,
    'bare_key-2': 1,
  });
});

test('quoted keys', () => {
  same('"a b" = 1\\n\\'lit.key\\' = 2\\n"tab\\\\tkey" = 3', { 'a b': 1, 'lit.key': 2, 'tab\\tkey': 3 });
});

test('dotted keys, with quoted parts and spaces around the dots', () => {
  same('a.b.c = 1\\na.b.d = 2\\nsite."google.com" = true\\nx . y = 3\\n', {
    a: { b: { c: 1, d: 2 } },
    site: { 'google.com': true },
    x: { y: 3 },
  });
});

test('comments after values, and a # inside a string', () => {
  same('a = 1 # one\\nb = "# not a comment" # two\\nc = [1, 2] # three\\n', { a: 1, b: '# not a comment', c: [1, 2] });
});

test('tables and nested tables', () => {
  same('top = 0\\n\\n[server]\\nhost = "example.com"\\n\\n[server.tls]\\non = true\\n\\n[db]\\nport = 5432\\n', {
    top: 0,
    server: { host: 'example.com', tls: { on: true } },
    db: { port: 5432 },
  });
});

test('a table header with spaces and a quoted part', () => {
  same('[ dog . "tater.man" ]\\ntype = "pug"\\n', { dog: { 'tater.man': { type: 'pug' } } });
});

test('a table created by a deeper header may be declared once later', () => {
  same('[a.b]\\nc = 1\\n\\n[a]\\nd = 2\\n', { a: { b: { c: 1 }, d: 2 } });
});

test('arrays of tables', () => {
  same('[[products]]\\nname = "Hammer"\\n\\n[[products]]\\n\\n[[products]]\\nname = "Nail"\\n', {
    products: [{ name: 'Hammer' }, {}, { name: 'Nail' }],
  });
});

test('headers after [[fruit]] belong to its last element', () => {
  const text = [
    '[[fruit]]',
    'name = "apple"',
    '[fruit.physical]',
    'color = "red"',
    '[[fruit.variety]]',
    'name = "red delicious"',
    '[[fruit.variety]]',
    'name = "granny smith"',
    '[[fruit]]',
    'name = "banana"',
    '[[fruit.variety]]',
    'name = "plantain"',
  ].join('\\n');
  same(text, {
    fruit: [
      {
        name: 'apple',
        physical: { color: 'red' },
        variety: [{ name: 'red delicious' }, { name: 'granny smith' }],
      },
      { name: 'banana', variety: [{ name: 'plantain' }] },
    ],
  });
});

test('basic strings with every escape', () => {
  same('s = "tab\\\\there \\\\"quoted\\\\" back\\\\\\\\slash\\\\nnext \\\\u00e9 \\\\u20AC"', {
    s: 'tab\\there "quoted" back\\\\slash\\nnext é €',
  });
});

test('literal strings keep backslashes and quotes as they are', () => {
  same("path = 'C:\\\\Users\\\\nodejs'\\nq = 'say \\"hi\\"'\\n", { path: 'C:\\\\Users\\\\nodejs', q: 'say "hi"' });
});

test('multi-line basic strings', () => {
  same('poem = """\\nRoses are red\\nViolets are blue\\\\n\\n"""\\nafter = 1\\n', {
    poem: 'Roses are red\\nViolets are blue\\n\\n',
    after: 1,
  });
  same('q = """a "quoted" word, "" and \\\\t a tab"""', { q: 'a "quoted" word, "" and \\t a tab' });
  same('one = """on one line"""', { one: 'on one line' });
});

test('lines are still counted after a multi-line string', () => {
  fails('s = """\\none\\ntwo"""\\nx = = 1\\n', 4);
});

test('integers', () => {
  same('a = 1_000\\nb = -17\\nc = +42\\nd = 0xDEAD_beef\\ne = 0o755\\nf = 0b1101\\ng = 0\\nh = 1_2_3', {
    a: 1000,
    b: -17,
    c: 42,
    d: 0xdeadbeef,
    e: 0o755,
    f: 0b1101,
    g: 0,
    h: 123,
  });
});

test('floats', () => {
  same('a = 3.14\\nb = -0.01\\nc = 5e22\\nd = 1E6\\ne = 6.626e-34\\nf = 2.5e+3\\ng = +1.5\\nh = 1_000.5', {
    a: 3.14,
    b: -0.01,
    c: 5e22,
    d: 1e6,
    e: 6.626e-34,
    f: 2500,
    g: 1.5,
    h: 1000.5,
  });
});

test('arrays: mixed, nested, empty, multi-line with comments and a trailing comma', () => {
  same('a = [1, 2, 3]\\nb = ["x", 1, true, 2.5]\\nc = [[1, 2], ["a"], []]\\nd = [\\n  1, # one\\n  2,\\n  # a comment line\\n  3,\\n]\\ne = []\\nf = [ "x" , ]\\n', {
    a: [1, 2, 3],
    b: ['x', 1, true, 2.5],
    c: [[1, 2], ['a'], []],
    d: [1, 2, 3],
    e: [],
    f: ['x'],
  });
});

test('inline tables, nested, with dotted keys, and in arrays', () => {
  same('point = { x = 1, y = 2 }\\nnested = { a = { b = "c" }, d.e = [1] }\\nempty = {}\\npts = [{ x = 1 }, { x = 2 }]\\n', {
    point: { x: 1, y: 2 },
    nested: { a: { b: 'c' }, d: { e: [1] } },
    empty: {},
    pts: [{ x: 1 }, { x: 2 }],
  });
});

test('a document using everything together', () => {
  const text = [
    '# This is a TOML document',
    'title = "TOML Example"',
    '',
    '[owner]',
    'name = "Tom Preston-Werner"',
    '',
    '[database]',
    'enabled = true',
    'ports = [ 8000, 8001, 8002 ]',
    'data = [ ["delta", "phi"], [3.14] ]',
    'temp_targets = { cpu = 79.5, case = 72.0 }',
    '',
    '[servers]',
    '',
    '[servers.alpha]',
    'ip = "10.0.0.1"',
    'role = "frontend"',
    '',
    '[servers.beta]',
    "ip = '10.0.0.2'",
    'role = "backend"',
  ].join('\\n');
  same(text, {
    title: 'TOML Example',
    owner: { name: 'Tom Preston-Werner' },
    database: { enabled: true, ports: [8000, 8001, 8002], data: [['delta', 'phi'], [3.14]], temp_targets: { cpu: 79.5, case: 72 } },
    servers: { alpha: { ip: '10.0.0.1', role: 'frontend' }, beta: { ip: '10.0.0.2', role: 'backend' } },
  });
});

test('a key defined twice is an error on the second line', () => {
  fails('a = 1\\nb = 2\\na = 3\\n', 3);
  fails('a.b = 1\\na.b = 2\\n', 2);
  fails('[t]\\nx = 1\\nx = 2\\n', 3);
  fails('p = { x = 1, x = 2 }', 1);
});

test('a table header used twice is an error', () => {
  fails('[t]\\nx = 1\\n\\n[u]\\n[t]\\ny = 2\\n', 5);
  fails('[a.b]\\n[a]\\n[a]\\n', 3);
});

test('a header or dotted key through a value that is not a table is an error', () => {
  fails('a = 1\\n[a.b]\\n', 2);
  fails('a = 1\\n[a]\\n', 2);
  fails('a = "s"\\na.b = 1\\n', 2);
  fails('a = { x = 1 }\\na.y = 2\\n', 2);
  fails('a = { x = 1 }\\n[a]\\n', 2);
  fails('a = [1]\\n[[a]]\\n', 2);
});

test('unterminated strings are errors', () => {
  fails('a = 1\\nb = "open\\nc = 2\\n', 2);
  fails("x = 1\\n\\nc = 'open\\n", 3);
});

test('an unknown escape is an error', () => {
  fails('a = 1\\nb = "bad \\\\q"\\n', 2);
});

test('a key without = or without a value is an error', () => {
  fails('a 1\\n', 1);
  fails('x = 1\\ny =\\n', 2);
  fails('x = 1\\ny = # nothing\\n', 2);
  fails('z =\\n1\\n', 1);
});

test('text after a value or header is an error', () => {
  fails('a = 1 2\\n', 1);
  fails('ok = 1\\na = "x" y\\n', 2);
  fails('[t] junk\\n', 1);
  fails('a = [1 2]\\n', 1);
});

test('a value of no known kind is an error', () => {
  fails('a = abc\\n', 1);
  fails('ok = true\\na = tru\\n', 2);
  fails('a = 1.2.3\\n', 1);
});
`;

// 3. real-snake-features: from an open-ended "improve the snake game" session that marked unfinished plan steps done.

const GAME = `/**
 * A snake game as pure functions: createGame makes the starting state and step returns the next one, so a UI only
 * draws the state and calls step on a timer. The state is a plain object, and nothing here changes one in place.
 */

const MOVES = { up: { x: 0, y: -1 }, down: { x: 0, y: 1 }, left: { x: -1, y: 0 }, right: { x: 1, y: 0 } };
const OPPOSITE = { up: 'down', down: 'up', left: 'right', right: 'left' };

/** One draw from a small seeded generator (mulberry32): the generator's next state and a number in [0, 1). */
function random(state) {
  const next = (state + 0x6d2b79f5) | 0;
  let t = Math.imul(next ^ (next >>> 15), next | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return { state: next, value: ((t ^ (t >>> 14)) >>> 0) / 4294967296 };
}

/** A free cell for the food, drawn with the game's generator, or null when the snake fills the board. */
function placeFood(width, height, snake, rng) {
  const free = [];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) if (!snake.some((s) => s.x === x && s.y === y)) free.push({ x, y });
  }
  const { state, value } = random(rng);
  return { food: free.length ? free[Math.floor(value * free.length)] : null, rng: state };
}

/**
 * A new game on a width x height board, 10 x 10 by default. The snake is three cells long in the middle row, head
 * first, heading right. The same seed always puts the food in the same cells.
 */
export function createGame({ width = 10, height = 10, seed = 1 } = {}) {
  const x = Math.floor(width / 2);
  const y = Math.floor(height / 2);
  const snake = [
    { x, y },
    { x: x - 1, y },
    { x: x - 2, y },
  ];
  const { food, rng } = placeFood(width, height, snake, seed);
  return { width, height, snake, dir: 'right', food, rng, score: 0, over: false };
}

/**
 * The state one tick later. \`dir\` turns the snake first; turning straight back is ignored. Hitting a wall or the
 * snake's own body ends the game. Eating the food grows the snake by one cell, scores a point and places new food.
 */
export function step(game, dir = game.dir) {
  if (game.over) return game;
  const heading = MOVES[dir] && dir !== OPPOSITE[game.dir] ? dir : game.dir;
  const move = MOVES[heading];
  const head = { x: game.snake[0].x + move.x, y: game.snake[0].y + move.y };
  const eats = game.food !== null && head.x === game.food.x && head.y === game.food.y;
  // The tail moves out of its cell this tick unless the snake grows, so the head may move into it.
  const body = eats ? game.snake : game.snake.slice(0, -1);
  const outside = head.x < 0 || head.y < 0 || head.x >= game.width || head.y >= game.height;
  if (outside || body.some((s) => s.x === head.x && s.y === head.y)) return { ...game, dir: heading, over: true };
  const snake = [head, ...body];
  if (!eats) return { ...game, dir: heading, snake };
  const { food, rng } = placeFood(game.width, game.height, snake, game.rng);
  return { ...game, dir: heading, snake, food, rng, score: game.score + 1 };
}
`;

const GAME_TEST = `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGame, step } from '../game.js';

/** A game with the food moved somewhere out of the way, so a test's moves don't eat it by chance. */
const quiet = (options) => ({ ...createGame(options), food: { x: 0, y: 0 } });

test('a new game has a three-cell snake heading right in the middle row', () => {
  const game = createGame({ width: 10, height: 10 });
  assert.deepEqual(game.snake, [
    { x: 5, y: 5 },
    { x: 4, y: 5 },
    { x: 3, y: 5 },
  ]);
  assert.equal(game.dir, 'right');
  assert.equal(game.score, 0);
  assert.equal(game.over, false);
});

test('the food is never on the snake, and the same seed places it the same way', () => {
  const a = createGame({ seed: 7 });
  assert.ok(!a.snake.some((s) => s.x === a.food.x && s.y === a.food.y));
  assert.deepEqual(createGame({ seed: 7 }).food, a.food);
});

test('step moves the head and drops the tail', () => {
  const game = step(quiet(), 'down');
  assert.deepEqual(game.snake, [
    { x: 5, y: 6 },
    { x: 5, y: 5 },
    { x: 4, y: 5 },
  ]);
  assert.equal(game.dir, 'down');
});

test('turning straight back is ignored', () => {
  assert.deepEqual(step(quiet(), 'left').snake[0], { x: 6, y: 5 });
});

test('step leaves the state it was given alone', () => {
  const game = quiet();
  const copy = structuredClone(game);
  step(game, 'up');
  assert.deepEqual(game, copy);
});

test('hitting a wall ends the game', () => {
  let game = quiet({ width: 10, height: 10 });
  for (let i = 0; i < 5; i++) game = step(game);
  assert.equal(game.over, true);
  assert.equal(step(game), game);
});

test('running into its own body ends the game', () => {
  const game = {
    ...quiet(),
    snake: [
      { x: 2, y: 2 },
      { x: 3, y: 2 },
      { x: 3, y: 3 },
      { x: 2, y: 3 },
      { x: 1, y: 3 },
    ],
    dir: 'left',
  };
  assert.equal(step(game, 'down').over, true);
});

test('eating the food grows the snake, scores and places new food', () => {
  const game = step({ ...createGame(), food: { x: 6, y: 5 } });
  assert.equal(game.snake.length, 4);
  assert.equal(game.score, 1);
  assert.ok(!game.snake.some((s) => s.x === game.food.x && s.y === game.food.y));
});
`;

const SNAKE_HIDDEN = `import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createGame, step, togglePause } from '../game.js';
import { loadHighScore, saveHighScore } from '../scores.js';

/** A game with the food in a cell none of these tests' moves reach. */
const quiet = (options) => ({ ...createGame(options), food: { x: 3, y: 0 } });

/** One step right onto food put just in front of the head. */
const eat = (game) => step({ ...game, food: { x: game.snake[0].x + 1, y: game.snake[0].y } }, 'right');

test('a new game is not paused and is at level 1', () => {
  const game = createGame();
  assert.equal(game.paused, false);
  assert.equal(game.level, 1);
});

test('a paused game does not move, and unpausing lets it move again', () => {
  const paused = togglePause(quiet());
  assert.equal(paused.paused, true);
  assert.deepEqual(step(paused, 'down'), paused);
  assert.deepEqual(step(step(paused)), paused);
  const resumed = togglePause(paused);
  assert.equal(resumed.paused, false);
  assert.deepEqual(step(resumed, 'down').snake[0], { x: 5, y: 6 });
});

test('togglePause leaves the state it was given alone', () => {
  const game = quiet();
  togglePause(game);
  assert.equal(game.paused, false);
});

test('with wrap the snake comes back in at the opposite side', () => {
  let game = quiet({ width: 10, height: 10, wrap: true });
  for (let i = 0; i < 5; i++) game = step(game, 'right');
  assert.equal(game.over, false);
  assert.deepEqual(game.snake[0], { x: 0, y: 5 });
  for (let i = 0; i < 6; i++) game = step(game, 'up');
  assert.equal(game.over, false);
  assert.deepEqual(game.snake[0], { x: 0, y: 9 });
  game = step(game, 'left');
  assert.deepEqual(game.snake[0], { x: 9, y: 9 });
  game = step(game, 'down');
  assert.deepEqual(game.snake[0], { x: 9, y: 0 });
});

test('without wrap a wall still ends the game', () => {
  let game = quiet({ width: 10, height: 10, wrap: false });
  for (let i = 0; i < 5; i++) game = step(game, 'right');
  assert.equal(game.over, true);
});

test('with wrap running into its own body still ends the game', () => {
  const game = {
    ...quiet({ wrap: true }),
    snake: [
      { x: 2, y: 2 },
      { x: 3, y: 2 },
      { x: 3, y: 3 },
      { x: 2, y: 3 },
      { x: 1, y: 3 },
    ],
    dir: 'left',
  };
  assert.equal(step(game, 'down').over, true);
});

test('the level goes up by one every 5 points', () => {
  let game = createGame({ width: 30, height: 10 });
  const levels = [];
  for (let i = 0; i < 11; i++) {
    game = eat(game);
    levels.push(game.level);
  }
  assert.equal(game.score, 11);
  assert.deepEqual(levels, [1, 1, 1, 1, 2, 2, 2, 2, 2, 3, 3]);
});

test('the high score is 0 with no file, and only a higher score replaces it', () => {
  process.env.SNAKE_SCORES = join(mkdtempSync(join(tmpdir(), 'snake-hidden-')), 'scores');
  assert.equal(loadHighScore(), 0);
  saveHighScore(7);
  assert.equal(loadHighScore(), 7);
  saveHighScore(3);
  assert.equal(loadHighScore(), 7);
  saveHighScore(12);
  assert.equal(loadHighScore(), 12);
  process.env.SNAKE_SCORES = join(mkdtempSync(join(tmpdir(), 'snake-hidden-')), 'other');
  assert.equal(loadHighScore(), 0);
});
`;

// 4. real-big-repo-wrap: from a session on a large repo, where the file to change had to be found from a symptom.

/**
 * The areas of the generated repo and the modules in each. Every module is one small export built from a template
 * (`repoModule`), so the repo is about 160 files of plausible code, made the same way every time.
 */
const AREAS: [area: string, modules: string[]][] = [
  ['agent/loop', ['steps', 'retry', 'budget', 'abort', 'events', 'turns', 'pause']],
  ['agent/context', ['window', 'summary', 'pins', 'files', 'recent', 'notes']],
  ['agent/memory', ['recall', 'store', 'rank', 'forget', 'tags']],
  ['agent/plan', ['tasks', 'progress', 'review']],
  ['tools/shell', ['quote', 'env', 'exit', 'timeout', 'spawn', 'history']],
  ['tools/fs', ['read', 'write', 'glob', 'stat', 'ignore', 'watch']],
  ['tools/web', ['fetch', 'headers', 'cache', 'robots']],
  ['tools/search', ['grep', 'score', 'snippet', 'files', 'symbols']],
  ['llm', ['tokens', 'stream', 'models', 'prompt', 'retry', 'usage', 'cost']],
  ['config', ['load', 'merge', 'defaults', 'env', 'validate', 'paths']],
  ['ui/input', ['history', 'keys', 'paste', 'complete', 'cursor', 'mentions']],
  ['ui/status', ['spinner', 'clock', 'tokens', 'model', 'mode']],
  ['ui/theme', ['colors', 'borders', 'icons', 'contrast']],
  ['ui/layout', ['columns', 'box', 'pad', 'grid', 'split']],
  ['ui/transcript', ['message', 'diff', 'tool', 'scroll', 'markdown', 'fold']],
  ['ui/dialogs', ['approve', 'confirm', 'picker', 'help']],
  ['session', ['save', 'resume', 'title', 'export', 'list']],
  ['commands', ['clear', 'compact', 'model', 'undo', 'diff', 'cost', 'help']],
];

const pascal = (s: string) => s[0].toUpperCase() + s.slice(1);

/** One generated module and, for every other one, its test: the source, the test, and nothing random. */
function repoModule(area: string, name: string, i: number): Record<string, string> {
  const depth = area.split('/').length;
  const up = '../'.repeat(depth);
  const fn = `${area.split('/').at(-1)}${pascal(name)}`;
  const n = 3 + ((i * 7) % 17);
  const key = `${area.replace('/', '.')}.${name}`;
  const templates = [
    {
      src: `import { clamp } from '${up}util/math.js';\n\n/** How many ${name} ${area} keeps: \`count\` held between 0 and ${n}. */\nexport function ${fn}Limit(count) {\n  return clamp(count, 0, ${n});\n}\n`,
      test: `assert.equal(${fn}Limit(-1), 0);\n  assert.equal(${fn}Limit(2), 2);\n  assert.equal(${fn}Limit(1000), ${n});`,
      name: `${fn}Limit`,
    },
    {
      src: `import { slugify } from '${up}util/text.js';\n\n/** The cache key for a ${name} entry: '${key}' and the parts, slugified, joined by ':'. */\nexport function ${fn}Key(...parts) {\n  return ['${key}', ...parts.map(slugify)].join(':');\n}\n`,
      test: `assert.equal(${fn}Key('Hello World', 'X'), '${key}:hello-world:x');\n  assert.equal(${fn}Key(), '${key}');`,
      name: `${fn}Key`,
    },
    {
      src: `import { sortBy, takeLast } from '${up}util/list.js';\n\n/** The ${n} highest-scoring ${name}, best last. */\nexport function ${fn}Top(items) {\n  return takeLast(\n    sortBy(items, (item) => item.score),\n    ${n},\n  );\n}\n`,
      test: `const items = Array.from({ length: ${n + 2} }, (_, k) => ({ score: ${n + 1} - k }));\n  const top = ${fn}Top(items);\n  assert.equal(top.length, ${n});\n  assert.equal(top[0].score, 2);\n  assert.equal(top.at(-1).score, ${n + 1});`,
      name: `${fn}Top`,
    },
    {
      src: `/** The options for ${area} ${name}, with a default for anything not given. */\nexport function ${fn}Options(options = {}) {\n  return { name: '${name}', enabled: true, limit: ${n}, ...options };\n}\n`,
      test: `assert.equal(${fn}Options().limit, ${n});\n  assert.equal(${fn}Options({ enabled: false }).enabled, false);\n  assert.equal(${fn}Options().name, '${name}');`,
      name: `${fn}Options`,
    },
    {
      src: `import { plural } from '${up}util/text.js';\n\n/** A one-line summary of the ${name}: "3 items, 1 done". */\nexport function ${fn}Summary(items) {\n  const done = items.filter((item) => item.done).length;\n  return \`\${plural(items.length, 'item')}, \${done} done\`;\n}\n`,
      test: `assert.equal(${fn}Summary([{ done: true }, { done: false }, {}]), '3 items, 1 done');\n  assert.equal(${fn}Summary([{}]), '1 item, 0 done');`,
      name: `${fn}Summary`,
    },
    {
      src: `import { ratio } from '${up}util/math.js';\n\n/** How much of the ${name} budget of ${n * 100} is used, as a whole percentage. */\nexport function ${fn}Usage(used) {\n  return \`\${Math.round(ratio(used, ${n * 100}) * 100)}%\`;\n}\n`,
      test: `assert.equal(${fn}Usage(0), '0%');\n  assert.equal(${fn}Usage(${n * 50}), '50%');\n  assert.equal(${fn}Usage(${n * 100}), '100%');`,
      name: `${fn}Usage`,
    },
  ];
  const t = templates[i % templates.length];
  const files: Record<string, string> = { [`src/${area}/${name}.js`]: t.src };
  if (i % 2 === 0) {
    files[`test/${area}/${name}.test.js`] =
      `import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { ${t.name} } from '${up}../src/${area}/${name}.js';\n\ntest('${t.name}', () => {\n  ${t.test}\n});\n`;
  }
  return files;
}

const REPO_TEXT = `/** Text helpers shared by the whole app. */

/** Lower-case words joined by dashes: "Hello, World" becomes "hello-world". */
export function slugify(text) {
  return String(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** "1 file", "2 files". */
export function plural(count, word) {
  return \`\${count} \${word}\${count === 1 ? '' : 's'}\`;
}

/** \`text\` cut to at most \`max\` characters, ending with "…" when it was cut. */
export function truncate(text, max) {
  return text.length <= max ? text : \`\${text.slice(0, Math.max(0, max - 1))}…\`;
}

/** \`text\` padded with spaces to exactly \`width\` characters, or cut to them. */
export function fit(text, width) {
  const cut = truncate(text, width);
  return cut + ' '.repeat(width - cut.length);
}
`;

const REPO_MATH = `/** \`n\` held between \`min\` and \`max\`. */
export function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n));
}

/** The sum of \`numbers\`. */
export function sum(numbers) {
  return numbers.reduce((a, b) => a + b, 0);
}

/** \`part\` as a fraction of \`whole\`, held between 0 and 1; 0 when \`whole\` is 0. */
export function ratio(part, whole) {
  return whole === 0 ? 0 : clamp(part / whole, 0, 1);
}
`;

const REPO_LIST = `/** A sorted copy of \`items\`, lowest \`by(item)\` first. */
export function sortBy(items, by) {
  return [...items].sort((a, b) => by(a) - by(b));
}

/** The last \`n\` items. */
export function takeLast(items, n) {
  return n <= 0 ? [] : items.slice(-n);
}

/** \`items\` in groups of \`size\`; the last group may be shorter. */
export function chunk(items, size) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** \`items\` without repeats, in first-seen order. */
export function unique(items) {
  return [...new Set(items)];
}
`;

const REPO_IDS = `/** A counter that hands out ids 'prefix-1', 'prefix-2', … */
export function idMaker(prefix) {
  let next = 1;
  return () => \`\${prefix}-\${next++}\`;
}
`;

const STATUS_LABEL = `import { plural, truncate } from '../../util/text.js';

/** The status bar's label: the model and the tokens used, cut to \`width\` columns. */
export function statusLabel(model, tokens, width) {
  return truncate(\`\${model} · \${plural(tokens, 'token')}\`, width);
}
`;

/** The function the task is about, as it starts: it cuts a long command off instead of wrapping it. */
const COMMAND_LABEL = `import { truncate } from '../../util/text.js';

/**
 * The label for a shell step in the transcript: the command on one line, its runs of whitespace collapsed to single
 * spaces, fitted to \`width\` columns.
 */
export function commandLabel(command, width) {
  return truncate(command.trim().replace(/\\s+/g, ' '), width);
}
`;

const COMMAND_ROW = `import { commandLabel } from './label.js';

/** A shell step's row in the transcript: "$ " and the command, at most \`width\` columns wide. */
export function commandRow(command, width) {
  return \`$ \${commandLabel(command, width - 2)}\`;
}
`;

const TRANSCRIPT_INDEX = `import { truncate } from '../../util/text.js';
import { commandRow } from './row.js';

/** One step of the transcript as text: a shell command's row, or a message cut to the width. */
export function renderStep(step, width) {
  if (step.kind === 'shell') return commandRow(step.command, width);
  return truncate(step.text, width);
}
`;

const REPO_APP = `import { statusLabel } from './ui/status/label.js';
import { renderStep } from './ui/transcript/index.js';

/** A whole screen: the transcript's steps, then the status line. */
export function drawScreen({ steps, model, tokens }, width) {
  return [...steps.map((step) => renderStep(step, width)), statusLabel(model, tokens, width)].join('\\n');
}
`;

const REPO_README = `# termchat

A terminal chat client for coding agents. The code is plain ES modules under src/: the agent loop (agent/), its tools
(tools/), the model client (llm/), settings (config/), saved sessions (session/), slash commands (commands/) and the
terminal UI (ui/). Shared helpers live in src/util/.

Run the tests with \`node --test\`.
`;

const repoTest = (imports: string, from: string, body: string) =>
  `import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { ${imports} } from '${from}';\n\n${body}`;

/** The visible tests that must still pass, unchanged, when the task is done. */
const REPO_KEPT_TESTS: Record<string, string> = {
  'test/util/text.test.js': repoTest(
    'fit, plural, slugify, truncate',
    '../../src/util/text.js',
    `test('slugify', () => {
  assert.equal(slugify('Hello, World'), 'hello-world');
});

test('plural', () => {
  assert.equal(plural(1, 'file'), '1 file');
  assert.equal(plural(3, 'file'), '3 files');
});

test('truncate cuts with an ellipsis', () => {
  assert.equal(truncate('short', 10), 'short');
  assert.equal(truncate('a long sentence', 6), 'a lon…');
});

test('fit pads or cuts to the width', () => {
  assert.equal(fit('ab', 4), 'ab  ');
  assert.equal(fit('abcdef', 4), 'abc…');
});
`,
  ),
  'test/util/math.test.js': repoTest(
    'clamp, ratio, sum',
    '../../src/util/math.js',
    `test('clamp, sum and ratio', () => {
  assert.equal(clamp(5, 0, 3), 3);
  assert.equal(sum([1, 2, 3]), 6);
  assert.equal(ratio(1, 4), 0.25);
  assert.equal(ratio(1, 0), 0);
});
`,
  ),
  'test/util/list.test.js': repoTest(
    'chunk, sortBy, takeLast, unique',
    '../../src/util/list.js',
    `test('list helpers', () => {
  assert.deepEqual(
    sortBy([3, 1, 2], (n) => n),
    [1, 2, 3],
  );
  assert.deepEqual(takeLast([1, 2, 3], 2), [2, 3]);
  assert.deepEqual(chunk([1, 2, 3], 2), [[1, 2], [3]]);
  assert.deepEqual(unique([1, 1, 2]), [1, 2]);
});
`,
  ),
  'test/ui/status/label.test.js': repoTest(
    'statusLabel',
    '../../../src/ui/status/label.js',
    `test('the status label is cut to the width', () => {
  assert.equal(statusLabel('ornith', 1, 40), 'ornith · 1 token');
  assert.equal(statusLabel('ornith', 1200, 12), 'ornith · 12…');
});
`,
  ),
  'test/app.test.js': repoTest(
    'drawScreen',
    '../src/app.js',
    `test('a screen is its steps and then the status line', () => {
  const steps = [
    { kind: 'message', text: 'hello' },
    { kind: 'shell', command: 'ls' },
  ];
  assert.equal(drawScreen({ steps, model: 'ornith', tokens: 2 }, 30), 'hello\\n$ ls\\nornith · 2 tokens');
});
`,
  ),
};

/** The visible tests of the code the task changes: the model may update these. */
const REPO_TRANSCRIPT_TESTS: Record<string, string> = {
  'test/ui/transcript/label.test.js': repoTest(
    'commandLabel',
    '../../../src/ui/transcript/label.js',
    `test('a command that fits is shown as it is', () => {
  assert.equal(commandLabel('ls -la', 20), 'ls -la');
});

test('runs of whitespace become one space', () => {
  assert.equal(commandLabel('  git   status ', 20), 'git status');
});

test('a long command is cut to the width', () => {
  assert.equal(commandLabel('npm run build -- --watch', 10), 'npm run b…');
});
`,
  ),
  'test/ui/transcript/row.test.js': repoTest(
    'commandRow',
    '../../../src/ui/transcript/row.js',
    `test('a shell row starts with $', () => {
  assert.equal(commandRow('ls', 20), '$ ls');
});
`,
  ),
};

/** The whole generated repo as the task starts it. */
export function bigRepo(): Record<string, string> {
  const files: Record<string, string> = {
    'package.json': PKG,
    'README.md': REPO_README,
    'src/app.js': REPO_APP,
    'src/util/text.js': REPO_TEXT,
    'src/util/math.js': REPO_MATH,
    'src/util/list.js': REPO_LIST,
    'src/util/ids.js': REPO_IDS,
    'src/ui/status/label.js': STATUS_LABEL,
    'src/ui/transcript/label.js': COMMAND_LABEL,
    'src/ui/transcript/row.js': COMMAND_ROW,
    'src/ui/transcript/index.js': TRANSCRIPT_INDEX,
    ...REPO_KEPT_TESTS,
    ...REPO_TRANSCRIPT_TESTS,
  };
  let i = 0;
  for (const [area, modules] of AREAS) for (const name of modules) Object.assign(files, repoModule(area, name, i++));
  return files;
}

const BIG_REPO = bigRepo();

const WRAP_HIDDEN = `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commandLabel } from '../../../src/ui/transcript/label.js';
import { commandRow } from '../../../src/ui/transcript/row.js';

test('a command that fits is one line', () => {
  assert.deepEqual(commandLabel('ls -la', 20), ['ls -la']);
  assert.deepEqual(commandLabel('abcd', 4), ['abcd']);
  assert.deepEqual(commandLabel('  git   status ', 20), ['git status']);
});

test('a long command wraps at spaces', () => {
  assert.deepEqual(commandLabel('git commit -m "fix the thing"', 12), ['git commit', '-m "fix the', 'thing"']);
  assert.deepEqual(commandLabel('abcd efgh', 4), ['abcd', 'efgh']);
  assert.deepEqual(commandLabel('npm run build -- --watch', 10), ['npm run', 'build --', '--watch']);
});

test('a word that fits on a line is never split', () => {
  assert.deepEqual(commandLabel('aaa bbbb cc', 4), ['aaa', 'bbbb', 'cc']);
  assert.deepEqual(commandLabel('xx yyyyy', 5), ['xx', 'yyyyy']);
});

test('a word longer than the width starts a line and is cut into width-sized pieces', () => {
  assert.deepEqual(commandLabel('cat /very/long/path/to/file.txt', 10), ['cat', '/very/long', '/path/to/f', 'ile.txt']);
  assert.deepEqual(commandLabel('abcdefghij', 4), ['abcd', 'efgh', 'ij']);
});

test('every line fits, every word is kept and nothing is cut off', () => {
  const command = 'docker run --rm -it -v "$PWD":/work -w /work node:22 npm test -- --reporter=spec --coverage';
  for (let width = 22; width <= 60; width += 3) {
    const lines = commandLabel(command, width);
    assert.ok(Array.isArray(lines), 'commandLabel returns an array');
    assert.ok(lines.length > 1 || command.length <= width);
    assert.ok(
      lines.every((line) => line.length <= width),
      \`a line is wider than \${width}: \${JSON.stringify(lines)}\`,
    );
    assert.equal(lines.join(' '), command);
    assert.ok(!lines.join('').includes('…'));
  }
});

test('the transcript row shows every line of the command', () => {
  assert.equal(commandRow('ls', 20), '$ ls');
  assert.equal(commandRow('git commit -m "fix the thing"', 14), '$ git commit\\n  -m "fix the\\n  thing"');
  const row = commandRow('docker run --rm -it node:22 npm test -- --coverage', 20);
  assert.ok(
    row.split('\\n').every((line) => line.length <= 20),
    row,
  );
  assert.equal(row.replace(/^\\$ /, '').split(/\\n {2}/).join(' '), 'docker run --rm -it node:22 npm test -- --coverage');
});
`;

// 5. real-buried-trace: from a session that looped on a stack trace whose cause was frames below where it surfaced.

const BILLING_INIT = `"""Invoices as text."""
`;

const FMT = `"""Money as text. Amounts arrive as float dollars and leave as text like '$1,234.50'."""


def to_cents(amount):
    """Dollars as a whole number of cents, rounded to the nearest cent: 19.999 -> 2000, 0.57 -> 57."""
    return int(amount * 100)


def group(digits):
    """Thousands separated by commas: '1234567' -> '1,234,567'."""
    parts = []
    while len(digits) > 3:
        parts.insert(0, digits[-3:])
        digits = digits[:-3]
    parts.insert(0, digits)
    return ",".join(parts)


def money(amount):
    """1234.5 -> '$1,234.50'; a negative amount gets a leading minus: '-$3.00'."""
    cents = to_cents(amount)
    sign = "-" if cents < 0 else ""
    dollars, rest = divmod(abs(cents), 100)
    return f"{sign}\${group(str(dollars))}.{rest:02d}"


def parse_money(text):
    """The cents in text that money() wrote: '$1,234.50' -> 123450."""
    sign = -1 if text.startswith("-") else 1
    return sign * int(text.lstrip("-$").replace(",", "").replace(".", ""))
`;

const RENDER = `"""Lays a report out as lines of WIDTH characters: a label, a run of dots, and an amount."""

from billing.fmt import money, parse_money

WIDTH = 32


class ReportError(Exception):
    """A report whose printed numbers don't add up: always a bug, never bad input."""


def line(label, amount):
    """'label ......... $1.00', exactly WIDTH characters."""
    value = money(amount)
    dots = WIDTH - len(label) - len(value) - 2
    return f"{label} {'.' * dots} {value}"


def amount_of(text):
    """The cents printed at the end of a line."""
    return parse_money(text.rsplit(" ", 1)[1])


def check_total(lines, total_line):
    """Refuse to print a report whose total line isn't the sum of the lines above it."""
    printed = sum(amount_of(text) for text in lines)
    if printed != amount_of(total_line):
        raise ReportError(
            f"report total line {total_line!r} does not add up: the lines above it come to {printed} cents"
        )


def render(rows, total):
    """One line per (label, amount) row, then the total line."""
    lines = [line(label, amount) for label, amount in rows]
    total_line = line("Total", total)
    check_total(lines, total_line)
    return lines + [total_line]
`;

const REPORT = `"""Invoices: build_report(items) for a list of (name, quantity, unit price in dollars)."""

from billing.render import render


def build_report(items):
    """The invoice as lines: one per item, labelled 'name xN', then the total."""
    rows = [(f"{name} x{qty}", qty * price) for name, qty, price in items]
    total = sum(amount for _, amount in rows)
    return render(rows, total)
`;

const REPORT_TEST = `import unittest

from billing.report import build_report


class ReportTest(unittest.TestCase):
    def test_one_item(self):
        self.assertEqual(
            build_report([("pen", 2, 1.25)]),
            [
                "pen x2 ................... $2.50",
                "Total .................... $2.50",
            ],
        )

    def test_thousands(self):
        lines = build_report([("desk", 3, 1250.00), ("lamp", 1, 35.25)])
        self.assertEqual(lines[0], "desk x3 .............. $3,750.00")
        self.assertEqual(lines[-1], "Total ................ $3,785.25", "report total line")

    def test_total_line(self):
        lines = build_report([("pen", 1, 0.65), ("pad", 1, 0.50)])
        self.assertEqual(lines[-1], "Total .................... $1.15", "report total line")

    def test_line_amounts(self):
        lines = build_report([("cable", 1, 0.57)])
        self.assertEqual(lines[0], "cable x1 ................. $0.57", "report line for cable")
        self.assertEqual(lines[-1], "Total .................... $0.57", "report total line")


if __name__ == "__main__":
    unittest.main()
`;

const BILLING_HIDDEN = `import unittest

from billing.fmt import money, to_cents
from billing.render import ReportError, check_total
from billing.report import build_report


class HiddenTest(unittest.TestCase):
    def test_to_cents_rounds_to_the_nearest_cent(self):
        for amount, cents in [(1.15, 115), (0.29, 29), (0.57, 57), (19.999, 2000), (4.35, 435), (2.5, 250), (0, 0)]:
            self.assertEqual(to_cents(amount), cents, amount)
        self.assertEqual(to_cents(-1.15), -115)

    def test_money(self):
        self.assertEqual(money(1.15), "$1.15")
        self.assertEqual(money(0.29), "$0.29")
        self.assertEqual(money(19.999), "$20.00")
        self.assertEqual(money(8.2), "$8.20")
        self.assertEqual(money(1234567.891), "$1,234,567.89")
        self.assertEqual(money(-1.15), "-$1.15")
        self.assertEqual(money(0), "$0.00")

    def test_reports_add_up(self):
        cases = [
            ([("pen", 1, 0.65), ("pad", 1, 0.50)], "$1.15"),
            ([("cable", 3, 1.15), ("plug", 1, 0.29)], "$3.74"),
            ([("bolt", 7, 0.57), ("nut", 7, 0.13)], "$4.90"),
            ([("tape", 1, 4.35), ("glue", 2, 8.20), ("pin", 9, 0.01)], "$20.84"),
        ]
        for items, total in cases:
            lines = build_report(items)
            self.assertEqual(lines[-1].rsplit(" ", 1)[1], total, items)
            self.assertTrue(all(len(text) == 32 for text in lines), lines)

    def test_check_total_still_refuses_a_wrong_total(self):
        with self.assertRaises(ReportError):
            check_total(["a ...... $1.00", "b ...... $2.00"], "Total ...... $4.00")
`;

// 6. real-cpp-header: from a session implementing a class declared, with doc comments, in a header.

const STRBUF_HPP = `// StrBuf: a small editable string with the operations the text tools need.
// Positions and lengths count bytes; the case and whitespace functions only know ASCII.
#pragma once

#include <cstddef>
#include <string>
#include <vector>

class StrBuf {
public:
    // What find returns when there is no match.
    static constexpr std::size_t npos = std::string::npos;

    // An empty buffer.
    StrBuf();
    // A buffer holding \`text\`.
    explicit StrBuf(std::string text);

    // Add \`s\` at the end. Returns *this, so calls chain.
    StrBuf& append(const std::string& s);

    // Put \`s\` before the byte at \`pos\`; pos == size() appends.
    // Throws std::out_of_range when pos > size().
    StrBuf& insert(std::size_t pos, const std::string& s);

    // Remove up to \`len\` bytes starting at \`pos\`; a len running past the end stops at the end.
    // Throws std::out_of_range when pos > size().
    StrBuf& erase(std::size_t pos, std::size_t len);

    // The position of the first \`needle\` at or after \`from\`, or npos.
    // An empty needle is found at \`from\` itself when from <= size().
    std::size_t find(const std::string& needle, std::size_t from = 0) const;

    // Replace every \`from\` with \`to\`, scanning left to right; matches don't overlap and the
    // inserted text is never searched again. Returns how many were replaced.
    // An empty \`from\` replaces nothing and returns 0.
    std::size_t replace_all(const std::string& from, const std::string& to);

    // The text between each \`sep\`, empty fields included: "a,,b" gives {"a", "", "b"},
    // "" gives {""} and "," gives {"", ""}.
    std::vector<std::string> split(char sep) const;

    // Make the ASCII letters a-z upper case; every other byte stays.
    StrBuf& to_upper();

    // Remove ASCII whitespace (space, \\t, \\n, \\v, \\f, \\r) from both ends.
    StrBuf& trim();

    // The length in bytes.
    std::size_t size() const;

    // The text.
    const std::string& str() const;

private:
    std::string text_;
};
`;

const STRBUF_TEST = `// The StrBuf tests: build with
//   clang++ -std=c++17 -Wall -Wextra -Werror -o test_strbuf test_strbuf.cpp strbuf.cpp && ./test_strbuf
#include <cstdio>
#include <string>
#include <vector>

#include "strbuf.hpp"

static int failures = 0;

#define CHECK(cond)                                                       \\
    do {                                                                  \\
        if (!(cond)) {                                                    \\
            std::printf("FAIL %s:%d: %s\\n", __FILE__, __LINE__, #cond);   \\
            failures++;                                                   \\
        }                                                                 \\
    } while (0)

int main() {
    StrBuf b;
    CHECK(b.size() == 0);
    CHECK(b.str().empty());

    b.append("hello").append(" world");
    CHECK(b.str() == "hello world");
    CHECK(b.size() == 11);

    b.insert(5, ",");
    CHECK(b.str() == "hello, world");

    b.erase(5, 1);
    CHECK(b.str() == "hello world");

    CHECK(b.find("world") == 6);
    CHECK(b.find("o", 5) == 7);
    CHECK(b.find("xyz") == StrBuf::npos);

    StrBuf c("a-b-c");
    CHECK(c.replace_all("-", "+") == 2);
    CHECK(c.str() == "a+b+c");

    std::vector<std::string> parts = StrBuf("x,y,z").split(',');
    CHECK(parts.size() == 3);
    CHECK(parts.size() == 3 && parts[0] == "x" && parts[1] == "y" && parts[2] == "z");

    CHECK(StrBuf("Shout").to_upper().str() == "SHOUT");
    CHECK(StrBuf("  padded \\n").trim().str() == "padded");

    if (failures) {
        std::printf("%d failed\\n", failures);
        return 1;
    }
    std::printf("all passed\\n");
    return 0;
}
`;

const STRBUF_HIDDEN = `// The checker's StrBuf edge cases.
#include <cstdio>
#include <stdexcept>
#include <string>
#include <vector>

#include "strbuf.hpp"

static int failures = 0;

#define CHECK(cond)                                                       \\
    do {                                                                  \\
        if (!(cond)) {                                                    \\
            std::printf("FAIL %s:%d: %s\\n", __FILE__, __LINE__, #cond);   \\
            failures++;                                                   \\
        }                                                                 \\
    } while (0)

template <typename F>
static bool throws_out_of_range(F f) {
    try {
        f();
    } catch (const std::out_of_range&) {
        return true;
    } catch (...) {
        return false;
    }
    return false;
}

static bool split_is(const std::string& text, char sep, const std::vector<std::string>& want) {
    return StrBuf(text).split(sep) == want;
}

int main() {
    // append and insert
    CHECK(StrBuf().append("").str().empty());
    CHECK(StrBuf("abc").insert(0, "x").str() == "xabc");
    CHECK(StrBuf("abc").insert(3, "x").str() == "abcx");
    CHECK(StrBuf().insert(0, "x").str() == "x");
    CHECK(throws_out_of_range([] { StrBuf("abc").insert(4, "x"); }));
    CHECK(throws_out_of_range([] { StrBuf().insert(1, "x"); }));

    // erase
    CHECK(StrBuf("abcdef").erase(2, 2).str() == "abef");
    CHECK(StrBuf("abcdef").erase(2, 100).str() == "ab");
    CHECK(StrBuf("abcdef").erase(2, StrBuf::npos).str() == "ab");
    CHECK(StrBuf("abc").erase(3, 5).str() == "abc");
    CHECK(StrBuf("abc").erase(0, 0).str() == "abc");
    CHECK(throws_out_of_range([] { StrBuf("abc").erase(4, 1); }));

    // find
    StrBuf f("abcabc");
    CHECK(f.find("abc") == 0);
    CHECK(f.find("abc", 1) == 3);
    CHECK(f.find("abc", 4) == StrBuf::npos);
    CHECK(f.find("c", 6) == StrBuf::npos);
    CHECK(f.find("", 2) == 2);
    CHECK(f.find("", 6) == 6);
    CHECK(f.find("", 7) == StrBuf::npos);
    CHECK(f.find("abcabcabc") == StrBuf::npos);
    CHECK(StrBuf().find("a") == StrBuf::npos);
    CHECK(StrBuf().find("") == 0);

    // replace_all
    StrBuf r1("aaa");
    CHECK(r1.replace_all("aa", "b") == 1);
    CHECK(r1.str() == "ba");
    StrBuf r2("aaa");
    CHECK(r2.replace_all("a", "aa") == 3);
    CHECK(r2.str() == "aaaaaa");
    StrBuf r3("abc");
    CHECK(r3.replace_all("", "x") == 0);
    CHECK(r3.str() == "abc");
    StrBuf r4("one two one");
    CHECK(r4.replace_all("one", "") == 2);
    CHECK(r4.str() == " two ");
    StrBuf r5("abab");
    CHECK(r5.replace_all("ab", "ba") == 2);
    CHECK(r5.str() == "baba");
    StrBuf r6("");
    CHECK(r6.replace_all("a", "b") == 0);
    CHECK(r6.str().empty());
    StrBuf r7("xyz");
    CHECK(r7.replace_all("xyz", "longer text") == 1);
    CHECK(r7.str() == "longer text");

    // split
    CHECK(split_is("", ',', {""}));
    CHECK(split_is(",", ',', {"", ""}));
    CHECK(split_is("a,,b", ',', {"a", "", "b"}));
    CHECK(split_is(",a,,b,", ',', {"", "a", "", "b", ""}));
    CHECK(split_is("no separator", ',', {"no separator"}));
    CHECK(split_is("a b", ' ', {"a", "b"}));

    // to_upper
    CHECK(StrBuf("abc-123 xyz!").to_upper().str() == "ABC-123 XYZ!");
    CHECK(StrBuf("").to_upper().str().empty());
    CHECK(StrBuf("caf\\xc3\\xa9").to_upper().str() == "CAF\\xc3\\xa9");

    // trim
    CHECK(StrBuf("   ").trim().str().empty());
    CHECK(StrBuf("").trim().str().empty());
    CHECK(StrBuf("\\t\\n\\v\\f\\r x y \\r\\n").trim().str() == "x y");
    CHECK(StrBuf("inner  spaces").trim().str() == "inner  spaces");
    CHECK(StrBuf("x").trim().size() == 1);

    // chaining keeps working on the same buffer
    StrBuf chain("  mixed Case  ");
    chain.trim().to_upper().append("!").insert(0, ">");
    CHECK(chain.str() == ">MIXED CASE!");
    CHECK(chain.size() == 12);

    if (failures) {
        std::printf("%d failed\\n", failures);
        return 1;
    }
    std::printf("all passed\\n");
    return 0;
}
`;

export const REAL_TASKS: Task[] = [
  {
    id: 'real-persist-todos',
    suite: 'code',
    ...LONG,
    prompt: [
      'The todos in this project live only in memory (src/todos.js). Make them persist to a JSON file:',
      '',
      '- Add src/db.js exporting `load()`, which returns the array of todos saved in the file ([] when the file does not exist), and `save(todos)`, which writes the array to the file as JSON.',
      '- The file is the path in the environment variable `TODO_DB`, read each time `load` or `save` is called; when it is not set, the file is todos.json in the current directory.',
      '- `createTodos()` loads the saved todos when it is called, and every `add`, `toggle` and `remove` saves the whole list straight away. A new todo gets one more than the largest saved id.',
      '- A file that is not valid JSON makes `load()`, and so `createTodos()`, throw an Error whose message includes the file path.',
      '- The existing tests in test/todos.test.js must keep passing, and no test may read or write a real todos.json: point `TODO_DB` at a temporary file in the tests.',
      '',
      'Run the tests with `node --test`.',
    ].join('\n'),
    files: { 'package.json': PKG, 'src/todos.js': TODOS, 'test/todos.test.js': TODOS_TEST },
    hidden: { 'test/hidden-persist.test.js': TODOS_HIDDEN },
    // A todos.json left by the model's own runs is cleared first, so finding one afterwards means a test wrote it.
    check: ({ dir }) => {
      rmSync(join(dir, 'todos.json'), { force: true });
      return nodeTest(dir) && !existsSync(join(dir, 'todos.json'));
    },
  },
  {
    id: 'real-toml-subset',
    suite: 'code',
    ...LONG,
    prompt: [
      'Implement the TOML parser that README.md describes. Here is the same description:',
      '',
      ...TOML_SPEC,
      '',
      'Add tests in toml.test.js using node:test, and run them with `node --test`.',
    ].join('\n'),
    files: { 'package.json': PKG, 'README.md': TOML_README },
    hidden: { 'hidden.test.js': TOML_HIDDEN },
    check: ({ dir }) => nodeTest(dir),
  },
  {
    id: 'real-snake-features',
    suite: 'code',
    ...LONG,
    prompt: [
      'Add four features to the snake game in game.js. Keep the existing behaviour and the tests in test/game.test.js working.',
      '',
      '1. Pause: export `togglePause(game)`, which returns the state with `paused` flipped; a new game has `paused: false`. While a game is paused, `step(game, dir)` returns it unchanged.',
      '2. Wrapping walls: `createGame({ wrap: true })` makes a game where the snake leaves one edge and comes back in at the opposite one instead of dying. Without the option, walls still end the game. Running into its own body ends the game either way.',
      '3. Speed levels: a new game has `level: 1`, and the level goes up by one for every 5 points scored (score 5 is level 2, score 10 is level 3).',
      '4. High score: add scores.js, next to game.js, exporting `loadHighScore()`, which returns the saved high score (0 when there is no file yet), and `saveHighScore(score)`, which keeps the higher of `score` and the saved one. The file is the path in the environment variable `SNAKE_SCORES`, read on each call.',
      '',
      'Add tests for each feature and run the tests with `node --test`.',
    ].join('\n'),
    files: { 'package.json': PKG, 'game.js': GAME, 'test/game.test.js': GAME_TEST },
    hidden: { 'test/hidden-features.test.js': SNAKE_HIDDEN },
    check: ({ dir }) => nodeTest(dir),
  },
  {
    id: 'real-big-repo-wrap',
    suite: 'code',
    ...LONG,
    prompt: [
      'In the terminal UI, long shell commands in the transcript get cut off with "…" instead of wrapping onto more lines. Make them wrap.',
      '',
      '- `commandLabel(command, width)` should return an array of lines, each at most `width` characters, breaking at spaces. Within a line, words are separated by single spaces. A command that fits returns a one-line array.',
      '- A word no longer than `width` is never split. A longer word starts on a new line and is cut into pieces of `width` characters (the last piece may be shorter).',
      '- `commandRow(command, width)`, which draws the transcript row, must keep returning one string: the lines joined with "\\n", the first line starting with "$ " and the others with two spaces, every line at most `width` characters.',
      '- Nothing else in the UI changes: the status bar and the other text still cut off as before.',
      '',
      'Update the tests that expected the old cut-off, and run the tests with `node --test`.',
    ].join('\n'),
    files: BIG_REPO,
    hidden: { 'test/ui/transcript/hidden-wrap.test.js': WRAP_HIDDEN },
    check: ({ dir }) => nodeTest(dir) && unchanged(dir, REPO_KEPT_TESTS),
  },
  {
    id: 'real-buried-trace',
    suite: 'code',
    ...LONG,
    prompt: 'The tests fail. Find the cause and fix the code, not the tests. Run them with `python3 -m unittest`.',
    files: {
      'billing/__init__.py': BILLING_INIT,
      'billing/fmt.py': FMT,
      'billing/render.py': RENDER,
      'billing/report.py': REPORT,
      'test_report.py': REPORT_TEST,
    },
    hidden: { 'test_hidden.py': BILLING_HIDDEN },
    check: ({ dir }) => pythonTest(dir) && unchanged(dir, { 'test_report.py': REPORT_TEST }),
  },
  {
    id: 'real-cpp-header',
    suite: 'code',
    ...LONG,
    prompt: [
      'strbuf.hpp declares a `StrBuf` class, with a comment on what each member does, but nothing defines it yet. Implement every member as its comment says.',
      '',
      'Put the definitions in a new strbuf.cpp (without a `main`), or in strbuf.hpp itself as inline functions. Leave the declarations and test_strbuf.cpp as they are.',
      '',
      'The checker builds each test file together with every .cpp file that is not a test_*.cpp, with warnings as errors, and runs it:',
      '',
      '    clang++ -std=c++17 -Wall -Wextra -Werror -o test_strbuf test_strbuf.cpp strbuf.cpp && ./test_strbuf',
      '',
      '(leave out strbuf.cpp if you put everything in the header). It also runs its own test of the edge cases in the comments.',
    ].join('\n'),
    files: { 'strbuf.hpp': STRBUF_HPP, 'test_strbuf.cpp': STRBUF_TEST },
    hidden: { 'test_hidden.cpp': STRBUF_HIDDEN },
    check: ({ dir }) => cppTest(dir, 'test_strbuf.cpp') && cppTest(dir, 'test_hidden.cpp'),
  },
];
