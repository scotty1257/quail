import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolResult } from '../src/tools/registry';

// The store opens its database on first use, so it is stubbed before the modules are imported.
const dir = mkdtempSync(join(tmpdir(), 'quail-apple-notes-'));
vi.stubEnv('QUAIL_DB', join(dir, 'quail.db'));
// A fake osascript: it saves its last argument, and fails with $FAKE_STDERR when that is set.
const sent = join(dir, 'sent.html');
const fake = join(dir, 'osascript');
writeFileSync(
  fake,
  [
    '#!/bin/sh',
    'if [ -n "$FAKE_STDERR" ]; then echo "$FAKE_STDERR" >&2; exit 1; fi',
    'for last; do :; done',
    `printf %s "$last" > "${sent}"`,
  ].join('\n'),
);
chmodSync(fake, 0o755);
vi.stubEnv('QUAIL_OSASCRIPT_BIN', fake);
// Another one, first on PATH, that must not be the one that runs. It keeps the real one out of reach as well.
const planted = join(dir, 'planted');
mkdirSync(planted);
writeFileSync(join(planted, 'osascript'), `#!/bin/sh\ntouch "${join(dir, 'planted-ran')}"\n`);
chmodSync(join(planted, 'osascript'), 0o755);
vi.stubEnv('PATH', `${planted}:/bin`);

const { appleProblem, noteHtml, noteText } = await import('../src/apple');
const store = await import('../src/store/db');
const { macNotesTool, notesTool } = await import('../src/tools/personal');

const ctx = { cwd: dir } as never;
const run = async (args: object) => (await macNotesTool.run(args as never, ctx)) as ToolResult;
const risk = (args: object) =>
  typeof macNotesTool.risk === 'function' ? macNotesTool.risk(args as never, ctx) : macNotesTool.risk;

beforeEach(() => {
  vi.stubEnv('FAKE_STDERR', '');
  rmSync(sent, { force: true });
});
afterAll(() => vi.unstubAllEnvs());

it('goes to macOS’s own osascript, not to one that a folder on the PATH has', async () => {
  await run({ action: 'add', text: 'a note' });
  expect(existsSync(join(dir, 'planted-ran'))).toBe(false);
  expect(existsSync(sent)).toBe(true);
});

describe('the text of a note', () => {
  it('puts the title on the first line, once', () => {
    expect(noteText('milk\neggs', 'Shopping')).toBe('Shopping\nmilk\neggs');
    expect(noteText('Shopping\nmilk', 'Shopping')).toBe('Shopping\nmilk');
    expect(noteText('  boiler code 4412\n')).toBe('boiler code 4412');
  });

  it('keeps markup characters, blank lines and indents as typed', () => {
    expect(noteHtml('A & B\n\n  - <b>"x"\\y')).toBe(
      '<div>A &amp; B</div><div><br></div><div>&nbsp;&nbsp;- &lt;b&gt;&quot;x&quot;\\y</div>',
    );
  });
});

describe('adding a note on the Mac', () => {
  it('sends it to the Notes app and keeps a copy that search finds', async () => {
    const r = await run({ action: 'add', title: 'Boiler', text: 'The "code" is 4412' });
    expect(r.isError).toBeFalsy();
    expect(r.output).toMatch(/Notes app/);
    expect(readFileSync(sent, 'utf8')).toBe('<div>Boiler</div><div>The &quot;code&quot; is 4412</div>');
    expect((await run({ action: 'search', text: 'boiler' })).output).toContain('The "code" is 4412');
  });

  it('stores nothing when the Notes app refuses, and names the setting to change', async () => {
    vi.stubEnv('FAKE_STDERR', 'execution error: Not authorized to send Apple events to Notes. (-1743)');
    const before = store.searchNotes('').length;
    const r = await run({ action: 'add', text: 'refused' });
    expect(r.isError).toBe(true);
    expect(r.output).toMatch(/Privacy & Security → Automation/);
    expect(store.searchNotes('').length).toBe(before);
  });

  it('needs text', async () => {
    expect((await run({ action: 'add', text: '  ' })).isError).toBe(true);
    expect(existsSync(sent)).toBe(false);
  });

  it('asks first and shows the whole note; search does not ask', async () => {
    expect(risk({ action: 'add', text: 'x' })).toBe('write');
    expect(risk({ action: 'search' })).toBe('safe');
    expect(await macNotesTool.preview?.({ action: 'add', title: 'T', text: 'body' } as never, ctx)).toBe('T\nbody');
    expect(await macNotesTool.preview?.({ action: 'search', text: 'body' } as never, ctx)).toBeUndefined();
  });
});

describe('deleting a note on the Mac', () => {
  it("removes quail's copy only, and says so", async () => {
    const r = await run({ action: 'delete', id: store.addNote('old') });
    expect(r.output).toMatch(/quail's copy/);
    expect(r.output).toMatch(/Notes app/);
    expect(existsSync(sent)).toBe(false);
  });
});

describe('off the Mac', () => {
  it('saves to the store alone, without asking', async () => {
    await notesTool.run({ action: 'add', text: 'private' } as never, ctx);
    expect(existsSync(sent)).toBe(false);
    expect(notesTool.risk).toBe('safe');
  });
});

describe('what went wrong with an Apple app', () => {
  it("reads the app's answer, not the command line that holds the note", () => {
    const e = Object.assign(new Error('Command failed: osascript -e … parking not allowed'), {
      stderr: '12:20: execution error: Notes got an error: AppleEvent handler failed. (-10000)\n',
    });
    expect(appleProblem('Notes', e)).toBe('Notes error: Notes got an error: AppleEvent handler failed. (-10000)');
  });

  it('says to look before trying again when the app never answered', () => {
    const e = Object.assign(new Error('Command failed'), { killed: true, stderr: '' });
    expect(appleProblem('Notes', e)).toMatch(/didn't answer in time.*check/i);
    const late = Object.assign(new Error('Command failed'), {
      stderr: '32:68: execution error: Notes got an error: AppleEvent timed out. (-1712)',
    });
    expect(appleProblem('Notes', late)).toMatch(/didn't answer in time.*check/i);
  });
});
