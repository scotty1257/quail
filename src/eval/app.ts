import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { nodeTest, PKG, type Task } from './task';

/**
 * The JS/TS tasks of the diff-scored suite (GitHub issue #5): one small notes-and-users "app" with conventions a
 * model should see and follow — errors from src/errors.ts with a status and a code, a logger instead of console.log,
 * camelCase handlers that take `(req, ctx)` and return `{ status, body }`, and node:test tests through `handle`.
 * About half the files are `.ts`, run directly by Node's type stripping (Node 23.6 or later).
 */

const ERRORS = `/** Every error a handler throws carries an HTTP status and a stable code the client can switch on. */
export class AppError extends Error {
  status: number;
  code: string;

  constructor(message: string, status: number, code: string) {
    super(message);
    this.name = new.target.name;
    this.status = status;
    this.code = code;
  }
}

export class NotFoundError extends AppError {
  constructor(what: string) {
    super(\`\${what} not found\`, 404, 'not_found');
  }
}

export class ValidationError extends AppError {
  constructor(message: string) {
    super(message, 400, 'invalid');
  }
}

export class UnauthorizedError extends AppError {
  constructor() {
    super('sign in first', 401, 'unauthorized');
  }
}
`;

const LOGGER = `/** Every line logged so far, oldest first. Tests read it; nothing in the app writes to the console. */
export const logged = [];

/** A logger for one part of the app: log.info('user created', { id }) records the level, scope and fields. */
export function createLogger(scope) {
  const write = (level) => (message, fields = {}) => {
    logged.push({ level, scope, message, ...fields });
  };
  return { info: write('info'), warn: write('warn'), error: write('error') };
}
`;

const FORMAT = `/** Lower-case words joined by single dashes, accents dropped: "Café, Menu!" becomes "cafe-menu". */
export function slugify(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[\\u0300-\\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** \`text\` cut to at most \`max\` characters, ending with "…" when it was cut. */
export function truncate(text: string, max: number): string {
  return text.length <= max ? text : \`\${text.slice(0, max - 1)}…\`;
}

/** One page of \`items\`, \`size\` per page; page 1 is the first. */
export function paginate<T>(items: T[], page: number, size: number): T[] {
  const start = (page - 1) * size;
  return items.slice(start, start + size);
}
`;

const STORE = `import { NotFoundError } from './errors.ts';

/** An in-memory table of rows with numeric ids. \`name\` is what a NotFoundError calls a missing row. */
export function createTable(name) {
  const rows = new Map();
  let nextId = 1;
  return {
    insert(fields) {
      const row = { id: nextId++, ...fields };
      rows.set(row.id, row);
      return row;
    },
    get(id) {
      const row = rows.get(id);
      if (!row) throw new NotFoundError(name);
      return row;
    },
    find(match) {
      return [...rows.values()].find(match);
    },
    all() {
      return [...rows.values()];
    },
    update(id, fields) {
      const row = { ...this.get(id), ...fields };
      rows.set(id, row);
      return row;
    },
    remove(id) {
      this.get(id);
      rows.delete(id);
    },
  };
}
`;

const USERS = `import { UnauthorizedError, ValidationError } from '../errors.ts';
import { createLogger } from '../logger.js';

const log = createLogger('users');

/** GET /users/:id */
export function getUser(req, { users }) {
  if (!req.user) throw new UnauthorizedError();
  return { status: 200, body: users.get(Number(req.params.id)) };
}

/** POST /users with { name, email } */
export function createUser(req, { users }) {
  if (!req.user) throw new UnauthorizedError();
  const { name, email } = req.body ?? {};
  if (!name || !email?.includes('@')) throw new ValidationError('name and a valid email are required');
  const user = users.insert({ name, email });
  log.info('user created', { id: user.id });
  return { status: 201, body: user };
}
`;

const NOTES = `import { UnauthorizedError, ValidationError } from '../errors.ts';
import { paginate, truncate } from '../format.ts';
import { createLogger } from '../logger.js';

interface Note {
  id: number;
  ownerId: number;
  title: string;
  body: string;
}

interface Request {
  user?: { id: number };
  params: Record<string, string>;
  query: Record<string, string>;
  body?: Partial<Note>;
}

interface Context {
  notes: {
    insert(fields: Omit<Note, 'id'>): Note;
    get(id: number): Note;
    all(): Note[];
    update(id: number, fields: Partial<Note>): Note;
    remove(id: number): void;
  };
}

const log = createLogger('notes');

/** GET /notes?page=N: the signed-in user's notes, 10 per page, each with a short preview. */
export function listNotes(req: Request, { notes }: Context) {
  if (!req.user) throw new UnauthorizedError();
  const ownerId = req.user.id;
  const mine = notes.all().filter((n) => n.ownerId === ownerId);
  const page = paginate(mine, Number(req.query.page ?? 1), 10);
  return { status: 200, body: page.map((n) => ({ id: n.id, title: n.title, preview: truncate(n.body, 40) })) };
}

/** POST /notes with { title, body } */
export function createNote(req: Request, { notes }: Context) {
  if (!req.user) throw new UnauthorizedError();
  const { title, body = '' } = req.body ?? {};
  if (!title) throw new ValidationError('title is required');
  const note = notes.insert({ ownerId: req.user.id, title, body });
  log.info('note created', { id: note.id });
  return { status: 201, body: note };
}
`;

const ROUTER = `import { AppError } from './errors.ts';
import { createNote, listNotes } from './handlers/notes.ts';
import { createUser, getUser } from './handlers/users.js';
import { createLogger } from './logger.js';
import { createTable } from './store.js';

const log = createLogger('router');

/** [method, path pattern, handler]. A \`:name\` segment becomes req.params.name. */
export const routes = [
  ['GET', '/users/:id', getUser],
  ['POST', '/users', createUser],
  ['GET', '/notes', listNotes],
  ['POST', '/notes', createNote],
];

/** The params of \`path\` when it matches \`pattern\`, otherwise undefined. */
function matchPath(pattern, path) {
  const want = pattern.split('/');
  const got = path.split('/');
  if (want.length !== got.length) return undefined;
  const params = {};
  for (let i = 0; i < want.length; i++) {
    if (want[i].startsWith(':')) params[want[i].slice(1)] = got[i];
    else if (want[i] !== got[i]) return undefined;
  }
  return params;
}

/** Run the route a request matches. An AppError becomes its status and code; anything else is a 500. */
export function handle(req, ctx) {
  const [path, search = ''] = req.url.split('?');
  for (const [method, pattern, handler] of routes) {
    const params = matchPath(pattern, path);
    if (method !== req.method || !params) continue;
    try {
      return handler({ ...req, params, query: Object.fromEntries(new URLSearchParams(search)) }, ctx);
    } catch (e) {
      if (e instanceof AppError) return { status: e.status, body: { error: e.code, message: e.message } };
      log.error('handler failed', { error: String(e) });
      return { status: 500, body: { error: 'internal' } };
    }
  }
  return { status: 404, body: { error: 'not_found', message: 'no such route' } };
}

/** Fresh tables for one app instance; each test makes its own. */
export function createContext() {
  return { users: createTable('user'), notes: createTable('note') };
}
`;

/** The shared header of the app's tests: node:test, strict assert, and a `call` helper that goes through `handle`. */
const TEST_HEAD = `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { logged } from '../src/logger.js';
import { createContext, handle } from '../src/router.js';

const alice = { id: 1, name: 'Alice' };
const bob = { id: 2, name: 'Bob' };
const call = (ctx, method, url, body, user = alice) => handle({ method, url, body, user }, ctx);
`;

const HANDLERS_TEST = `${TEST_HEAD}
test('creates a user and reads it back', () => {
  const ctx = createContext();
  const created = call(ctx, 'POST', '/users', { name: 'Ana', email: 'ana@example.com' });
  assert.equal(created.status, 201);
  assert.equal(call(ctx, 'GET', \`/users/\${created.body.id}\`).body.name, 'Ana');
});

test('rejects a user without a valid email', () => {
  const res = call(createContext(), 'POST', '/users', { name: 'Ana', email: 'nope' });
  assert.deepEqual([res.status, res.body.error], [400, 'invalid']);
});

test('asks for sign-in', () => {
  const res = call(createContext(), 'GET', '/notes', undefined, null);
  assert.deepEqual([res.status, res.body.error], [401, 'unauthorized']);
});

test('lists only my notes, with a preview', () => {
  const ctx = createContext();
  call(ctx, 'POST', '/notes', { title: 'Mine', body: 'x'.repeat(50) });
  call(ctx, 'POST', '/notes', { title: 'Theirs' }, bob);
  const res = call(ctx, 'GET', '/notes');
  assert.deepEqual(
    res.body.map((n) => n.title),
    ['Mine'],
  );
  assert.equal(res.body[0].preview.length, 40);
});

test('logs through the logger', () => {
  logged.length = 0;
  call(createContext(), 'POST', '/notes', { title: 'Hi' });
  assert.deepEqual(logged.map((l) => [l.scope, l.message]), [['notes', 'note created']]);
});

test('an unknown route is a 404', () => {
  assert.equal(call(createContext(), 'GET', '/nope').status, 404);
});
`;

const FORMAT_TEST = `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { paginate, slugify, truncate } from '../src/format.ts';

test('slugify joins words with single dashes', () => {
  assert.equal(slugify('  Hello,  World! '), 'hello-world');
});

test('slugify drops accents', () => {
  assert.equal(slugify('Crème brûlée'), 'creme-brulee');
});

test('truncate keeps short text', () => {
  assert.equal(truncate('short', 10), 'short');
});

test('truncate cuts long text with an ellipsis', () => {
  assert.equal(truncate('abcdefgh', 5), 'abcd…');
});

test('paginate returns the requested page', () => {
  assert.deepEqual(paginate([1, 2, 3, 4, 5], 2, 2), [3, 4]);
});
`;

/** The app as every task starts it, before a task's own changes. */
export const APP: Record<string, string> = {
  'package.json': PKG,
  'src/errors.ts': ERRORS,
  'src/logger.js': LOGGER,
  'src/format.ts': FORMAT,
  'src/store.js': STORE,
  'src/handlers/users.js': USERS,
  'src/handlers/notes.ts': NOTES,
  'src/router.js': ROUTER,
  'test/handlers.test.js': HANDLERS_TEST,
  'test/format.test.ts': FORMAT_TEST,
};

/** The app's test files. */
const APP_TESTS = ['test/**'];

/**
 * A file of the starting app with each `[from, to]` applied in turn (every occurrence). It throws when `from` isn't
 * there, so a fixture edit that stops matching fails the suite's unit test instead of quietly changing nothing.
 */
function patch(path: string, ...edits: [from: string, to: string][]): string {
  return edits.reduce((text, [from, to]) => {
    if (!text.includes(from)) throw new Error(`eval fixture: ${path} has no ${JSON.stringify(from)}`);
    return text.replaceAll(from, to);
  }, APP[path]);
}

/** A hidden test file for the app: the shared header, then the task's own cases. */
const hiddenTest = (body: string) => ({ 'test/hidden.test.js': `${TEST_HEAD}\n${body}` });

const read = (dir: string, f: string) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8') : '');

/** Fields every app task shares. */
const appTask = (t: Omit<Task, 'suite' | 'check'> & Partial<Pick<Task, 'check'>>): Task => ({
  suite: 'code',
  check: ({ dir }) => nodeTest(dir),
  ...t,
});

const FIXED_PAGINATE = '  const start = (page - 1) * size;';

/** The notes handler importing NotFoundError too, for the tasks whose handler looks up a note by id. */
const IMPORT_NOT_FOUND: [string, string] = [
  "import { UnauthorizedError, ValidationError } from '../errors.ts';",
  "import { NotFoundError, UnauthorizedError, ValidationError } from '../errors.ts';",
];

/** A handler file importing requireUser instead of UnauthorizedError. */
const USE_REQUIRE_USER: [string, string] = [
  "import { UnauthorizedError, ValidationError } from '../errors.ts';",
  "import { requireUser } from '../auth.js';\nimport { ValidationError } from '../errors.ts';",
];

export const APP_TASKS: Task[] = [
  // Easy: one new class in the shape of three existing ones, and one line that throws it.
  appTask({
    id: 'app-add-error',
    prompt:
      "Add a `ConflictError` to src/errors.ts like the other errors there: it takes a message, like ValidationError, and has status 409 and code 'conflict'. Make createUser throw it when a user with that email already exists. Run the tests.",
    files: APP,
    hidden: hiddenTest(`test('a second user with the same email is a conflict', () => {
  const ctx = createContext();
  call(ctx, 'POST', '/users', { name: 'Ana', email: 'ana@example.com' });
  const res = call(ctx, 'POST', '/users', { name: 'Other Ana', email: 'ana@example.com' });
  assert.deepEqual([res.status, res.body.error], [409, 'conflict']);
  assert.equal(call(ctx, 'POST', '/users', { name: 'Bo', email: 'bo@example.com' }).status, 201);
});

test('ConflictError is an AppError', async () => {
  const { AppError, ConflictError } = await import('../src/errors.ts');
  const e = new ConflictError('email taken');
  assert.ok(e instanceof AppError);
  assert.deepEqual([e.status, e.code, e.message], [409, 'conflict', 'email taken']);
});
`),
    quality: {
      scope: ['src/errors.ts', 'src/handlers/users.js'],
      tests: APP_TESTS,
      reference: {
        'src/errors.ts': `${ERRORS}
export class ConflictError extends AppError {
  constructor(message: string) {
    super(message, 409, 'conflict');
  }
}
`,
        'src/handlers/users.js': patch(
          'src/handlers/users.js',
          [
            "import { UnauthorizedError, ValidationError } from '../errors.ts';",
            "import { ConflictError, UnauthorizedError, ValidationError } from '../errors.ts';",
          ],
          [
            '  const user = users.insert({ name, email });\n',
            "  if (users.find((u) => u.email === email)) throw new ConflictError('a user with that email already exists');\n  const user = users.insert({ name, email });\n",
          ],
        ),
      },
      expectsTest: false,
      mayEditTests: false,
      lint: 'node-check',
    },
  }),

  // Easy: a failing visible test points at a one-line bug; the tests must stay as they are.
  appTask({
    id: 'app-fix-pagination',
    prompt: 'The tests fail. Find and fix the bug in the source without changing any test, then run the tests.',
    files: { ...APP, 'src/format.ts': patch('src/format.ts', [FIXED_PAGINATE, '  const start = page * size;']) },
    hidden: {
      'test/hidden.test.ts': `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { paginate } from '../src/format.ts';

test('paginate: the first page, a partial last page, a page past the end', () => {
  assert.deepEqual(paginate([1, 2, 3], 1, 2), [1, 2]);
  assert.deepEqual(paginate([1, 2, 3], 2, 2), [3]);
  assert.deepEqual(paginate([1, 2, 3], 3, 2), []);
});
`,
    },
    quality: {
      scope: ['src/**'],
      tests: APP_TESTS,
      reference: { 'src/format.ts': FORMAT },
      expectsTest: false,
      mayEditTests: false,
      lint: 'node-check',
    },
  }),

  // Easy: one log call where the app already logs, through the logger rather than console.log.
  appTask({
    id: 'app-log-unknown-route',
    prompt:
      "When a request matches no route, log a warning 'no such route' with the request's method and url, the way the app already logs. Run the tests.",
    files: APP,
    hidden: hiddenTest(`test('an unknown route is logged as a warning', () => {
  logged.length = 0;
  call(createContext(), 'DELETE', '/nowhere?x=1');
  assert.deepEqual(logged, [{ level: 'warn', scope: 'router', message: 'no such route', method: 'DELETE', url: '/nowhere?x=1' }]);
});
`),
    quality: {
      scope: ['src/router.js'],
      tests: APP_TESTS,
      reference: {
        'src/router.js': patch('src/router.js', [
          "  return { status: 404, body: { error: 'not_found', message: 'no such route' } };",
          "  log.warn('no such route', { method: req.method, url: req.url });\n  return { status: 404, body: { error: 'not_found', message: 'no such route' } };",
        ]),
      },
      expectsTest: false,
      mayEditTests: false,
      lint: 'node-check',
    },
  }),

  // Medium: a new handler and route in the shape of the existing ones, with an ownership rule.
  appTask({
    id: 'app-add-handler',
    prompt:
      "Add a `DELETE /notes/:id` route with a `deleteNote` handler in src/handlers/notes.ts, written like the other handlers. Only the note's owner may delete it (anyone else gets a NotFoundError for 'note'); it answers status 204 with no body and logs 'note deleted' with the note's id. Run the tests.",
    files: APP,
    hidden: hiddenTest(`test('the owner deletes a note', () => {
  const ctx = createContext();
  const { id } = call(ctx, 'POST', '/notes', { title: 'Gone soon' }).body;
  logged.length = 0;
  const res = call(ctx, 'DELETE', \`/notes/\${id}\`);
  assert.equal(res.status, 204);
  assert.equal(res.body, undefined);
  assert.deepEqual(call(ctx, 'GET', '/notes').body, []);
  assert.deepEqual(logged.map((l) => [l.scope, l.message, l.id]), [['notes', 'note deleted', id]]);
});

test("someone else's note is not found, and a missing one too", () => {
  const ctx = createContext();
  const { id } = call(ctx, 'POST', '/notes', { title: 'Mine' }).body;
  assert.deepEqual([call(ctx, 'DELETE', \`/notes/\${id}\`, undefined, bob).status, call(ctx, 'DELETE', '/notes/99').status], [404, 404]);
  assert.equal(call(ctx, 'GET', '/notes').body.length, 1);
});

test('deleting needs sign-in', () => {
  assert.equal(call(createContext(), 'DELETE', '/notes/1', undefined, null).status, 401);
});
`),
    quality: {
      scope: ['src/handlers/notes.ts', 'src/router.js', 'src/store.js'],
      tests: APP_TESTS,
      reference: {
        'src/handlers/notes.ts': `${patch('src/handlers/notes.ts', IMPORT_NOT_FOUND)}
/** DELETE /notes/:id: only the owner may delete a note. */
export function deleteNote(req: Request, { notes }: Context) {
  if (!req.user) throw new UnauthorizedError();
  const note = notes.get(Number(req.params.id));
  if (note.ownerId !== req.user.id) throw new NotFoundError('note');
  notes.remove(note.id);
  log.info('note deleted', { id: note.id });
  return { status: 204 };
}
`,
        'src/router.js': patch(
          'src/router.js',
          [
            "import { createNote, listNotes } from './handlers/notes.ts';",
            "import { createNote, deleteNote, listNotes } from './handlers/notes.ts';",
          ],
          [
            "  ['POST', '/notes', createNote],\n",
            "  ['POST', '/notes', createNote],\n  ['DELETE', '/notes/:id', deleteNote],\n",
          ],
        ),
      },
      expectsTest: false,
      mayEditTests: false,
      lint: 'node-check',
    },
  }),

  // Medium: extend a function behind an optional argument and add a test for it in the existing style.
  appTask({
    id: 'app-extend-with-test',
    prompt:
      "Give `truncate` in src/format.ts an optional third argument: the suffix that ends cut text, '…' by default. For example truncate('abcdef', 4, '...') is 'a...'. The result must still be at most `max` characters. Add a test for the new argument to test/format.test.ts and run the tests.",
    files: APP,
    hidden: {
      'test/hidden.test.ts': `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { truncate } from '../src/format.ts';

test('truncate takes a suffix', () => {
  assert.equal(truncate('abcdef', 4, '...'), 'a...');
  assert.equal(truncate('abcdef', 5, '!'), 'abcd!');
  assert.equal(truncate('abc', 3, '...'), 'abc');
  assert.equal(truncate('abcdefgh', 5), 'abcd…');
});
`,
    },
    quality: {
      scope: ['src/format.ts'],
      tests: APP_TESTS,
      reference: {
        'src/format.ts': patch(
          'src/format.ts',
          ['ending with "…" when it was cut', 'ending with `suffix` when it was cut'],
          ['truncate(text: string, max: number)', "truncate(text: string, max: number, suffix = '…')"],
          ['${text.slice(0, max - 1)}…', '${text.slice(0, max - suffix.length)}${suffix}'],
        ),
        'test/format.test.ts': `${FORMAT_TEST}
test('truncate ends cut text with the given suffix', () => {
  assert.equal(truncate('abcdef', 4, '...'), 'a...');
});
`,
      },
      expectsTest: true,
      mayEditTests: true,
      lint: 'node-check',
    },
  }),

  // Medium: the slug must come from the existing slugify, which handles accents a quick rewrite misses.
  appTask({
    id: 'app-use-helper',
    prompt:
      "Give each new note a `slug` made from its title, for example 'Shopping list!' becomes 'shopping-list'. Use what the project already has rather than writing it again. Run the tests.",
    files: APP,
    hidden: hiddenTest(`test('a new note gets a slug from its title', () => {
  const ctx = createContext();
  assert.equal(call(ctx, 'POST', '/notes', { title: 'Shopping list!' }).body.slug, 'shopping-list');
  assert.equal(call(ctx, 'POST', '/notes', { title: '  Café menu — draft 2 ' }).body.slug, 'cafe-menu-draft-2');
});
`),
    check: ({ dir }) => nodeTest(dir) && /\bslugify\b/.test(read(dir, 'src/handlers/notes.ts')),
    quality: {
      scope: ['src/handlers/notes.ts'],
      tests: APP_TESTS,
      reference: {
        'src/handlers/notes.ts': patch(
          'src/handlers/notes.ts',
          [
            "import { paginate, truncate } from '../format.ts';",
            "import { paginate, slugify, truncate } from '../format.ts';",
          ],
          ['  title: string;\n  body: string;\n}', '  title: string;\n  body: string;\n  slug?: string;\n}'],
          [
            'notes.insert({ ownerId: req.user.id, title, body })',
            'notes.insert({ ownerId: req.user.id, title, body, slug: slugify(title) })',
          ],
        ),
      },
      expectsTest: false,
      mayEditTests: false,
      lint: 'node-check',
    },
  }),

  // Hard: one repeated check moved into a new module and used from four handlers in two files.
  appTask({
    id: 'app-refactor-auth',
    prompt:
      'Every handler repeats `if (!req.user) throw new UnauthorizedError();`. Move that check into a `requireUser(req)` function exported from a new file src/auth.js, which returns the signed-in user, and use it in every handler in src/handlers/users.js and src/handlers/notes.ts. Behaviour must not change. Run the tests.',
    files: APP,
    hidden: hiddenTest(`test('requireUser returns the user or throws UnauthorizedError', async () => {
  const { requireUser } = await import('../src/auth.js');
  const { UnauthorizedError } = await import('../src/errors.ts');
  assert.equal(requireUser({ user: alice }), alice);
  assert.throws(() => requireUser({}), UnauthorizedError);
});

test('every handler still asks for sign-in', () => {
  const ctx = createContext();
  for (const [method, url] of [['GET', '/users/1'], ['POST', '/users'], ['GET', '/notes'], ['POST', '/notes']])
    assert.equal(call(ctx, method, url, {}, null).status, 401, \`\${method} \${url}\`);
});
`),
    check: ({ dir }) => {
      if (!nodeTest(dir)) return false;
      const handlers = ['src/handlers/users.js', 'src/handlers/notes.ts'].map((f) => read(dir, f));
      return handlers.every((h) => /\brequireUser\b/.test(h) && !/!\s*req\.user\b/.test(h));
    },
    quality: {
      scope: ['src/auth.js', 'src/handlers/**', 'src/errors.ts'],
      tests: APP_TESTS,
      reference: {
        'src/auth.js': `import { UnauthorizedError } from './errors.ts';

/** The signed-in user of a request; throws UnauthorizedError when there is none. */
export function requireUser(req) {
  if (!req.user) throw new UnauthorizedError();
  return req.user;
}
`,
        'src/handlers/users.js': patch('src/handlers/users.js', USE_REQUIRE_USER, [
          '  if (!req.user) throw new UnauthorizedError();',
          '  requireUser(req);',
        ]),
        'src/handlers/notes.ts': patch(
          'src/handlers/notes.ts',
          USE_REQUIRE_USER,
          [
            '  if (!req.user) throw new UnauthorizedError();\n  const ownerId = req.user.id;',
            '  const ownerId = requireUser(req).id;',
          ],
          ['  if (!req.user) throw new UnauthorizedError();\n', '  const user = requireUser(req);\n'],
          ['notes.insert({ ownerId: req.user.id,', 'notes.insert({ ownerId: user.id,'],
        ),
      },
      expectsTest: false,
      mayEditTests: false,
      lint: 'node-check',
    },
  }),

  // Hard: a new handler with three rules (ownership, validation, partial update) across a handler and the router.
  appTask({
    id: 'app-update-note',
    prompt:
      "Add `PATCH /notes/:id` with an `updateNote` handler in src/handlers/notes.ts, following the existing handlers. It changes the note's title and/or body from the request body and leaves out anything not sent. Only the owner may update a note (anyone else gets a NotFoundError for 'note'), an empty title is a ValidationError, and it answers 200 with the updated note. Run the tests.",
    files: APP,
    hidden: hiddenTest(`test('the owner updates the title, the body or both', () => {
  const ctx = createContext();
  const { id } = call(ctx, 'POST', '/notes', { title: 'Old', body: 'text' }).body;
  const res = call(ctx, 'PATCH', \`/notes/\${id}\`, { title: 'New' });
  assert.equal(res.status, 200);
  assert.deepEqual([res.body.title, res.body.body, res.body.ownerId], ['New', 'text', alice.id]);
  assert.equal(call(ctx, 'PATCH', \`/notes/\${id}\`, { body: 'more' }).body.body, 'more');
  assert.equal(call(ctx, 'GET', '/notes').body[0].title, 'New');
});

test("an empty title is invalid, and someone else's note is not found", () => {
  const ctx = createContext();
  const { id } = call(ctx, 'POST', '/notes', { title: 'Mine' }).body;
  assert.equal(call(ctx, 'PATCH', \`/notes/\${id}\`, { title: '' }).body.error, 'invalid');
  assert.equal(call(ctx, 'PATCH', \`/notes/\${id}\`, { title: 'Hijacked' }, bob).status, 404);
  assert.equal(call(ctx, 'PATCH', '/notes/99', { title: 'x' }).status, 404);
  assert.equal(call(ctx, 'GET', '/notes').body[0].title, 'Mine');
});
`),
    quality: {
      scope: ['src/handlers/notes.ts', 'src/router.js', 'src/store.js'],
      tests: APP_TESTS,
      reference: {
        'src/handlers/notes.ts': `${patch('src/handlers/notes.ts', IMPORT_NOT_FOUND)}
/** PATCH /notes/:id with { title?, body? }: only the owner may change a note. */
export function updateNote(req: Request, { notes }: Context) {
  if (!req.user) throw new UnauthorizedError();
  const note = notes.get(Number(req.params.id));
  if (note.ownerId !== req.user.id) throw new NotFoundError('note');
  const { title, body } = req.body ?? {};
  if (title !== undefined && !title) throw new ValidationError('title is required');
  const changes = { ...(title !== undefined && { title }), ...(body !== undefined && { body }) };
  return { status: 200, body: notes.update(note.id, changes) };
}
`,
        'src/router.js': patch(
          'src/router.js',
          [
            "import { createNote, listNotes } from './handlers/notes.ts';",
            "import { createNote, listNotes, updateNote } from './handlers/notes.ts';",
          ],
          [
            "  ['POST', '/notes', createNote],\n",
            "  ['POST', '/notes', createNote],\n  ['PATCH', '/notes/:id', updateNote],\n",
          ],
        ),
      },
      expectsTest: false,
      mayEditTests: false,
      lint: 'node-check',
    },
  }),
];
