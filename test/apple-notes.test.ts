import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolResult } from '../src/tools/registry';

// The store opens its database on first use, so it is stubbed before the modules are imported.
const dir = mkdtempSync(join(tmpdir(), 'quail-apple-notes-'));
vi.stubEnv('QUAIL_DB', join(dir, 'quail.db'));
// A fake osascript: it saves its last argument. What is done to the Notes app is test/perform-apple.test.ts's.
const sent = join(dir, 'sent.html');
const fake = join(dir, 'osascript');
writeFileSync(fake, ['#!/bin/sh', 'for last; do :; done', `printf %s "$last" > "${sent}"`].join('\n'));
chmodSync(fake, 0o755);
vi.stubEnv('QUAIL_OSASCRIPT_BIN', fake);
// Another one, first on PATH, that must not be the one that runs. It keeps the real one out of reach as well.
const planted = join(dir, 'planted');
mkdirSync(planted);
writeFileSync(join(planted, 'osascript'), `#!/bin/sh\ntouch "${join(dir, 'planted-ran')}"\n`);
chmodSync(join(planted, 'osascript'), 0o755);
vi.stubEnv('PATH', `${planted}:/bin`);

const { appleProblem, listReminders, noteHtml, noteText } = await import('../src/apple');
const store = await import('../src/store/db');
const { macNotesTool, notesTool } = await import('../src/tools/personal');

const ctx = { cwd: dir } as never;
const run = async (args: object) => (await macNotesTool.run(args as never, ctx)) as ToolResult;
const risk = (args: object) =>
  typeof macNotesTool.risk === 'function' ? macNotesTool.risk(args as never, ctx) : macNotesTool.risk;

beforeEach(() => rmSync(sent, { force: true }));
afterAll(() => vi.unstubAllEnvs());

it('goes to macOS’s own osascript, not to one that a folder on the PATH has', async () => {
  await listReminders();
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
  it('goes through its row, with the whole note on the card, and needs text', () => {
    const draft = (args: object) => macNotesTool.effect?.({ action: 'add', ...args } as never, ctx);
    expect(draft({ title: 'Boiler', text: 'The "code" is 4412' })).toMatchObject({
      ...{ kind: 'note.add', scope: 'folder:default', args: { action: 'add', text: 'Boiler\nThe "code" is 4412' } },
      shown: {
        title: 'Add a note: Boiler',
        rows: [{ label: 'Folder', value: 'the default one in Notes' }],
        body: 'Boiler\nThe "code" is 4412',
      },
    });
    const long = 'x'.repeat(100);
    expect(draft({ text: `${long}\n${long}` })).toMatchObject({
      shown: { title: `Add a note: ${'x'.repeat(80)}…`, body: `${long}\n${long}` },
    });
    expect(draft({ text: '  ' })).toEqual({ problem: 'text is required: a blank note is not saved.' });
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
  it('goes through its row too, into quail’s own notes and without asking', () => {
    const draft = (text: string) => notesTool.effect?.({ action: 'add', text } as never, ctx);
    expect(draft('Boiler\n4412')).toMatchObject({
      ...{ kind: 'note.add', scope: 'notes', recipients: [], args: { action: 'add', text: 'Boiler\n4412' } },
      shown: {
        title: 'Add a note: Boiler',
        rows: [{ label: 'Kept in', value: "quail's notes" }],
        body: 'Boiler\n4412',
      },
    });
    expect(draft('Boiler')).not.toHaveProperty('asks');
    expect(notesTool.risk).toBe('safe');
    expect(notesTool.effect?.({ action: 'search', text: 'Boiler' } as never, ctx)).toBeUndefined();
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
