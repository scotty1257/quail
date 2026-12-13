// Runs inside Electron's utilityProcess: tries what quail's engine needs and posts one JSON object to the parent.
// The parent (main.mjs) passes the bundled hub's path and a temp folder in process.argv.
import { mkdirSync, mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const [hubBundle] = process.argv.slice(2);
const result = { node: process.versions.node, electron: process.versions.electron, execArgv: process.execArgv };

async function check(name, fn) {
  try {
    result[name] = { ok: true, detail: await fn() };
  } catch (error) {
    result[name] = { ok: false, error: String(error?.stack ?? error) };
  }
}

await check('sqlite', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const dir = mkdtempSync(join(tmpdir(), 'quail-spike-sqlite-'));
  const db = new DatabaseSync(join(dir, 'probe.db'));
  const mode = db.prepare('PRAGMA journal_mode = WAL').get();
  db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
  db.prepare('INSERT INTO t (v) VALUES (?)').run('hello');
  const row = db.prepare('SELECT v FROM t').get();
  db.close();
  if (row.v !== 'hello') throw new Error(`read back ${JSON.stringify(row)}`);
  return `journal_mode ${mode.journal_mode}, read back ${row.v}`;
});

await check('wasm', async () => {
  const mod = require('@vscode/tree-sitter-wasm');
  await mod.Parser.init();
  const language = await mod.Language.load(
    require.resolve('@vscode/tree-sitter-wasm/wasm/tree-sitter-typescript.wasm'),
  );
  const parser = new mod.Parser();
  parser.setLanguage(language);
  const type = parser.parse('const x = 1;').rootNode.type;
  if (type !== 'program') throw new Error(`root node ${type}`);
  return `root node ${type}`;
});

await check('hub', async () => {
  const { SessionHub } = await import(pathToFileURL(hubBundle).href);
  const { loadConfig } = await import(pathToFileURL(join(hubBundle, '..', 'spike-config.js')).href);
  const root = mkdtempSync(join(tmpdir(), 'quail-spike-root-'));
  mkdirSync(root, { recursive: true });
  const hub = new SessionHub({ config: loadConfig(), roots: [root] });
  return `constructed ${hub.constructor.name}`;
});

process.parentPort.postMessage(result);
