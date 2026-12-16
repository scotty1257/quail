// Stub for the bundled helper process (issue #116). The real helper will replace this file; the spike only asks
// whether a copied Node runtime, launched from a directory with a bare environment, can do what quail needs.
// Prints one line of JSON: { node, checks: { name: { ok, detail } }, ok }. Exits 0 only when every check passed.
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const helperDir = dirname(fileURLToPath(import.meta.url));

/** Runs one named check and turns a thrown error into a failed check, so every check reports. */
async function check(name, run) {
  try {
    const { ok, detail } = await run();
    return [name, { ok: Boolean(ok), detail: String(detail) }];
  } catch (error) {
    return [name, { ok: false, detail: `${error?.code ? `${error.code}: ` : ''}${error?.message ?? error}` }];
  }
}

// node:sqlite opens a WAL database under the temp directory, so the copied runtime needs its own SQLite support.
const sqlite = () =>
  check('sqlite', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const base = join(tmpdir(), `quail-spike-${process.pid}-${randomUUID()}.db`);
    const db = new DatabaseSync(base);
    try {
      const mode = db.prepare('PRAGMA journal_mode=WAL').get().journal_mode;
      if (mode !== 'wal') return { ok: false, detail: `journal_mode was ${mode}, not wal` };
      db.exec('CREATE TABLE spike (id INTEGER PRIMARY KEY, label TEXT)');
      db.prepare('INSERT INTO spike (label) VALUES (?)').run('round trip');
      const row = db.prepare('SELECT label FROM spike').get();
      return { ok: row.label === 'round trip', detail: `wal, read back "${row.label}"` };
    } finally {
      db.close();
      for (const suffix of ['', '-wal', '-shm']) rmIfExists(base + suffix);
    }
  });

// tree-sitter parses through WebAssembly; the .wasm files must load from inside the bundle.
const wasm = () =>
  check('wasm', async () => {
    const mod = require('@vscode/tree-sitter-wasm');
    await mod.Parser.init();
    const language = await mod.Language.load(
      require.resolve('@vscode/tree-sitter-wasm/wasm/tree-sitter-typescript.wasm'),
    );
    const parser = new mod.Parser();
    parser.setLanguage(language);
    const tree = parser.parse('const x = 1;');
    const type = tree.rootNode.type;
    return { ok: type === 'program', detail: `root node ${type}` };
  });

// quail resolves its own TypeScript from the install (src/lsp/find.ts), so the copy must resolve it inside itself.
const typescript = () =>
  check('typescript', async () => {
    const resolved = realpathSync(require.resolve('typescript/package.json'));
    const inside = resolved.startsWith(realpathSync(helperDir) + '/');
    return { ok: inside, detail: resolved };
  });

const spaces = () =>
  check('spaces', async () => {
    const path = join(process.cwd(), 'a file with spaces.txt');
    const text = `written at ${new Date().toISOString()}`;
    writeFileSync(path, text);
    try {
      const back = readFileSync(path, 'utf8');
      return { ok: back === text, detail: `read back ${back.length} characters` };
    } finally {
      rmIfExists(path);
    }
  });

// Names only: the values may hold secrets, and the report is printed.
const env = () =>
  check('env', async () => {
    const names = Object.keys(process.env).sort();
    return { ok: true, detail: names.join(' ') };
  });

function rmIfExists(path) {
  if (existsSync(path)) unlinkSync(path);
}

const results = Object.fromEntries(await Promise.all([sqlite(), wasm(), typescript(), spaces(), env()]));
const ok = Object.values(results).every((result) => result.ok);
process.stdout.write(`${JSON.stringify({ node: process.version, checks: results, ok })}\n`);
process.exit(ok ? 0 : 1);
