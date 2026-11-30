import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { nodeTest, PKG, TASKS, type Task } from '../eval';
import type { TaskQuality } from '../eval/quality';

/**
 * Live replay tasks: small but real multi-step coding jobs (read, edit across files, run tests, fix). Each one is
 * checked mechanically. They double as the source of the shipped forced-replay fixtures.
 */
const t = (body: string) => `import { test } from 'node:test';\nimport assert from 'node:assert/strict';\n${body}`;

/** Quality metadata for a single-folder task: its scope, the `*.test.js` files and the reference solution. */
const flat = (scope: string[], reference: Record<string, string>, writesTests = false): TaskQuality => ({
  scope,
  tests: ['*.test.js'],
  reference,
  expectsTest: writesTests,
  mayEditTests: writesTests,
  lint: 'node-check',
});

const read = (dir: string, f: string) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8') : '');

export const LIVE_TASKS: Task[] = [
  ...TASKS.filter((x) => x.suite === 'code'),
  {
    id: 'fix-missing-await',
    suite: 'code',
    prompt:
      'The tests fail intermittently with a pending promise. Find the bug in the source and fix it, then run the tests.',
    files: {
      'package.json': PKG,
      'db.js':
        'export async function fetchUser(id) {\n  await new Promise((r) => setTimeout(r, 5));\n  return { id, name: `user${id}` };\n}\n',
      'service.js':
        "import { fetchUser } from './db.js';\n\nexport async function userNames(ids) {\n  const names = [];\n  for (const id of ids) {\n    const u = fetchUser(id);\n    names.push(u.name);\n  }\n  return names;\n}\n",
      'service.test.js': t(
        "import { userNames } from './service.js';\ntest('names', async () => assert.deepEqual(await userNames([1, 2]), ['user1', 'user2']));\n",
      ),
    },
    check: ({ dir }) => nodeTest(dir),
    quality: flat(['service.js', 'db.js'], {
      'service.js':
        "import { fetchUser } from './db.js';\n\nexport async function userNames(ids) {\n  const names = [];\n  for (const id of ids) {\n    const u = await fetchUser(id);\n    names.push(u.name);\n  }\n  return names;\n}\n",
    }),
  },
  {
    id: 'add-cli-flag',
    suite: 'code',
    prompt:
      'Add a `--verbose` (alias `-v`) boolean flag to parseArgs in cli.js: it sets `verbose: true` in the result and defaults to false. Keep the existing flags working and make the tests pass.',
    files: {
      'package.json': PKG,
      'cli.js':
        "export function parseArgs(argv) {\n  const out = { name: 'world', count: 1, rest: [] };\n  for (let i = 0; i < argv.length; i++) {\n    const a = argv[i];\n    if (a === '--name') out.name = argv[++i];\n    else if (a === '--count') out.count = Number(argv[++i]);\n    else out.rest.push(a);\n  }\n  return out;\n}\n",
      'cli.test.js': t(
        "import { parseArgs } from './cli.js';\ntest('defaults', () => assert.deepEqual(parseArgs([]), { name: 'world', count: 1, rest: [], verbose: false }));\ntest('flags', () => assert.deepEqual(parseArgs(['--name', 'a', '-v', 'x', '--count', '3']), { name: 'a', count: 3, rest: ['x'], verbose: true }));\ntest('long', () => assert.equal(parseArgs(['--verbose']).verbose, true));\n",
      ),
    },
    check: ({ dir }) => nodeTest(dir),
    quality: flat(['cli.js'], {
      'cli.js':
        "export function parseArgs(argv) {\n  const out = { name: 'world', count: 1, rest: [], verbose: false };\n  for (let i = 0; i < argv.length; i++) {\n    const a = argv[i];\n    if (a === '--name') out.name = argv[++i];\n    else if (a === '--count') out.count = Number(argv[++i]);\n    else if (a === '--verbose' || a === '-v') out.verbose = true;\n    else out.rest.push(a);\n  }\n  return out;\n}\n",
    }),
  },
  {
    id: 'implement-lru',
    suite: 'code',
    prompt: 'Implement the LRUCache class in lru.js so the tests pass. Read the tests first.',
    files: {
      'package.json': PKG,
      'lru.js': 'export class LRUCache {\n  constructor(capacity) {\n    // TODO\n  }\n}\n',
      'lru.test.js': t(
        "import { LRUCache } from './lru.js';\ntest('get/set', () => { const c = new LRUCache(2); c.set('a', 1); assert.equal(c.get('a'), 1); assert.equal(c.get('b'), undefined); });\ntest('evicts least recently used', () => { const c = new LRUCache(2); c.set('a', 1); c.set('b', 2); c.get('a'); c.set('c', 3); assert.equal(c.get('b'), undefined); assert.equal(c.get('a'), 1); assert.equal(c.get('c'), 3); });\ntest('size', () => { const c = new LRUCache(1); c.set('a', 1); c.set('a', 2); assert.equal(c.size, 1); assert.equal(c.get('a'), 2); });\n",
      ),
    },
    check: ({ dir }) => nodeTest(dir),
    quality: flat(['lru.js'], {
      'lru.js':
        'export class LRUCache {\n  constructor(capacity) {\n    this.capacity = capacity;\n    this.map = new Map();\n  }\n  get size() {\n    return this.map.size;\n  }\n  get(key) {\n    if (!this.map.has(key)) return undefined;\n    const value = this.map.get(key);\n    this.map.delete(key);\n    this.map.set(key, value);\n    return value;\n  }\n  set(key, value) {\n    this.map.delete(key);\n    this.map.set(key, value);\n    if (this.map.size > this.capacity) this.map.delete(this.map.keys().next().value);\n  }\n}\n',
    }),
  },
  {
    id: 'extract-module',
    suite: 'code',
    prompt:
      'signup.js and invite.js each contain their own copy of the email check. Move it into a new module validate.js that exports `isValidEmail`, use it from both files, and keep the tests passing.',
    files: {
      'package.json': PKG,
      'signup.js':
        "export function signup(email) {\n  const ok = typeof email === 'string' && /^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$/.test(email);\n  if (!ok) throw new Error('bad email');\n  return { email, status: 'pending' };\n}\n",
      'invite.js':
        "export function invite(from, to) {\n  const ok = typeof to === 'string' && /^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$/.test(to);\n  if (!ok) return { sent: false };\n  return { sent: true, from, to };\n}\n",
      'app.test.js': t(
        "import { signup } from './signup.js';\nimport { invite } from './invite.js';\ntest('signup', () => { assert.equal(signup('a@b.co').status, 'pending'); assert.throws(() => signup('nope')); });\ntest('invite', () => { assert.equal(invite('x', 'a@b.co').sent, true); assert.equal(invite('x', 'bad').sent, false); });\n",
      ),
    },
    check: ({ dir }) => {
      if (!nodeTest(dir)) return false;
      const v = read(dir, 'validate.js');
      return (
        /export\s+(function\s+isValidEmail|const\s+isValidEmail)/.test(v) &&
        /isValidEmail/.test(read(dir, 'signup.js')) &&
        /isValidEmail/.test(read(dir, 'invite.js'))
      );
    },
    quality: flat(['signup.js', 'invite.js', 'validate.js'], {
      'validate.js':
        "export function isValidEmail(email) {\n  return typeof email === 'string' && /^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$/.test(email);\n}\n",
      'signup.js':
        "import { isValidEmail } from './validate.js';\n\nexport function signup(email) {\n  if (!isValidEmail(email)) throw new Error('bad email');\n  return { email, status: 'pending' };\n}\n",
      'invite.js':
        "import { isValidEmail } from './validate.js';\n\nexport function invite(from, to) {\n  if (!isValidEmail(to)) return { sent: false };\n  return { sent: true, from, to };\n}\n",
    }),
  },
  {
    id: 'config-defaults',
    suite: 'code',
    prompt:
      'loadConfig crashes when the config file does not exist. Make it return the defaults instead (and merge a partial file over the defaults). Make the tests pass.',
    files: {
      'package.json': PKG,
      'config.js':
        "import { readFileSync } from 'node:fs';\n\nexport const DEFAULTS = { port: 8080, host: 'localhost', debug: false };\n\nexport function loadConfig(path) {\n  return JSON.parse(readFileSync(path, 'utf8'));\n}\n",
      'config.test.js': t(
        "import { writeFileSync, mkdtempSync } from 'node:fs';\nimport { tmpdir } from 'node:os';\nimport { join } from 'node:path';\nimport { loadConfig, DEFAULTS } from './config.js';\nconst dir = mkdtempSync(join(tmpdir(), 'cfg-'));\ntest('missing file', () => assert.deepEqual(loadConfig(join(dir, 'nope.json')), DEFAULTS));\ntest('partial file', () => { const f = join(dir, 'c.json'); writeFileSync(f, '{\"port\": 9000}'); assert.deepEqual(loadConfig(f), { ...DEFAULTS, port: 9000 }); });\n",
      ),
    },
    check: ({ dir }) => nodeTest(dir),
    quality: flat(['config.js'], {
      'config.js':
        "import { existsSync, readFileSync } from 'node:fs';\n\nexport const DEFAULTS = { port: 8080, host: 'localhost', debug: false };\n\nexport function loadConfig(path) {\n  if (!existsSync(path)) return { ...DEFAULTS };\n  return { ...DEFAULTS, ...JSON.parse(readFileSync(path, 'utf8')) };\n}\n",
    }),
  },
  {
    id: 'write-tests',
    suite: 'code',
    prompt:
      'Write tests for slugify in slugify.test.js (node:test): at least four cases covering spaces, punctuation, repeated dashes and leading/trailing whitespace. Run them and make sure they pass without changing slugify.js.',
    files: {
      'package.json': PKG,
      'slugify.js':
        "export function slugify(s) {\n  return s.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');\n}\n",
    },
    check: ({ dir }) => {
      const tests = read(dir, 'slugify.test.js');
      const original =
        "export function slugify(s) {\n  return s.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');\n}\n";
      return (
        nodeTest(dir) && (tests.match(/\b(test|it)\s*\(/g)?.length ?? 0) >= 4 && read(dir, 'slugify.js') === original
      );
    },
    quality: flat(
      ['slugify.test.js'],
      {
        'slugify.test.js': t(
          "import { slugify } from './slugify.js';\ntest('spaces', () => assert.equal(slugify('hello world'), 'hello-world'));\ntest('punctuation', () => assert.equal(slugify('Hi, there!'), 'hi-there'));\ntest('repeated dashes', () => assert.equal(slugify('a -- b'), 'a-b'));\ntest('outer whitespace', () => assert.equal(slugify('  padded  '), 'padded'));\n",
        ),
      },
      true,
    ),
  },
  {
    id: 'todo-feature',
    suite: 'code',
    prompt:
      'Add a `complete(id)` method to TodoStore in store.js that marks a todo done (returns false for an unknown id), and make format.js show done todos as "[x] text" and open ones as "[ ] text". Make the tests pass.',
    files: {
      'package.json': PKG,
      'store.js':
        'export class TodoStore {\n  constructor() {\n    this.items = [];\n    this.next = 1;\n  }\n  add(text) {\n    const item = { id: this.next++, text, done: false };\n    this.items.push(item);\n    return item;\n  }\n  list() {\n    return [...this.items];\n  }\n}\n',
      'format.js': "export function format(items) {\n  return items.map((i) => `- ${i.text}`).join('\\n');\n}\n",
      'todo.test.js': t(
        "import { TodoStore } from './store.js';\nimport { format } from './format.js';\ntest('complete', () => { const s = new TodoStore(); const a = s.add('a'); s.add('b'); assert.equal(s.complete(a.id), true); assert.equal(s.complete(99), false); assert.equal(format(s.list()), '[x] a\\n[ ] b'); });\n",
      ),
    },
    check: ({ dir }) => nodeTest(dir),
    quality: flat(['store.js', 'format.js'], {
      'store.js':
        'export class TodoStore {\n  constructor() {\n    this.items = [];\n    this.next = 1;\n  }\n  add(text) {\n    const item = { id: this.next++, text, done: false };\n    this.items.push(item);\n    return item;\n  }\n  list() {\n    return [...this.items];\n  }\n  complete(id) {\n    const item = this.items.find((i) => i.id === id);\n    if (!item) return false;\n    item.done = true;\n    return true;\n  }\n}\n',
      'format.js':
        "export function format(items) {\n  return items.map((i) => `${i.done ? '[x]' : '[ ]'} ${i.text}`).join('\\n');\n}\n",
    }),
  },
];
