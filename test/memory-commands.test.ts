import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type { Message } from 'ollama';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const client = vi.hoisted(() => ({
  embed: vi.fn(),
  listModels: vi.fn(),
  complete: vi.fn(),
}));
vi.mock('../src/llm/client', () => client);

const { DEFAULTS } = await import('../src/config');
const store = await import('../src/store/db');
const journal = await import('../src/store/memory');
const memory = await import('../src/memory');
const { linkEntities } = await import('../src/memory/classify');
const { storeEpisode } = await import('../src/memory/episodes');
const { storeProfile } = await import('../src/memory/profile');
const { runMemoryCommand, exportJournal, importJournal } = await import('../src/memory/commands');

const config = () => structuredClone(DEFAULTS);
const run = (line: string) => runMemoryCommand(config(), line.split(' ').filter(Boolean));
const tempDb = () => join(mkdtempSync(join(tmpdir(), 'quail-memcmd-')), 'quail.db');

beforeEach(() => {
  store.closeDb();
  store.getDb(tempDb());
  memory.resetEmbedState();
  client.embed.mockReset().mockResolvedValue(undefined);
  client.listModels.mockReset().mockResolvedValue([]);
  client.complete.mockReset();
});
afterEach(() => store.closeDb());

describe('/memory', () => {
  it('lists memories grouped by kind, with where they came from', async () => {
    journal.addRecord({ text: 'Is a nurse.', kind: 'identity', source: 'user' });
    journal.addRecord({
      text: 'Has type 1 diabetes.',
      kind: 'identity',
      source: 'auto',
      sensitive: true,
      sessionId: 'abcd1234ef',
    });
    journal.addRecord({ text: 'Prefers metric units.', kind: 'preference', source: 'tool' });
    const out = (await run('')).markdown ?? '';
    expect(out).toMatch(
      /\*\*Identity\*\*\n- Has type 1 diabetes\. `#2` _auto · from abcd1234 · sensitive_\n- Is a nurse\. `#1`\n/,
    );
    expect(out).toMatch(/\*\*Preference\*\*\n- Prefers metric units\. `#3` _saved by the model_/);
    expect(out.indexOf('Identity')).toBeLessThan(out.indexOf('Preference'));
  });

  it('says how to start when there is nothing', async () => {
    expect((await run('')).markdown).toMatch(/No memories yet/);
  });

  it('says when the list is cut, and search still finds the oldest', async () => {
    journal.addRecord({ text: 'Is allergic to penicillin.', source: 'user' });
    for (let i = 0; i < 499; i++) journal.addRecord({ text: `Fact number ${i}.`, source: 'user' });
    const whole = (await run('')).markdown ?? '';
    expect(whole).toContain('penicillin');
    expect(whole).not.toContain('newest');
    journal.addRecord({ text: 'One more fact.', source: 'user' });
    const cut = (await run('')).markdown ?? '';
    expect(cut).not.toContain('penicillin');
    expect(cut).toContain('These are the newest 500 of 501. `/memory search <text>` looks through all of them.');
    expect((await run('search penicillin')).markdown).toBe('- Is allergic to penicillin. `#1`');
  });

  it('says when a search shows only the closest matches', async () => {
    for (let i = 0; i < 12; i++) journal.addRecord({ text: `Tea number ${i}.`, source: 'user' });
    expect((await run('search tea')).markdown).not.toContain('closest');
    journal.addRecord({ text: 'Tea, again.', source: 'user' });
    const cut = (await run('search tea')).markdown ?? '';
    expect(cut.match(/^- /gm)).toHaveLength(12);
    expect(cut).toContain('These are the 12 closest. Add a word to narrow it down.');
  });

  it.each(['café', 'Škoda', 'йога', '서울'])('search finds %s whichever way its letters were stored', async (word) => {
    const forms = ['NFC', 'NFD'].map((form) => word.normalize(form));
    for (const form of forms) journal.addRecord({ text: `Likes ${form}.`, source: 'user' });
    for (const form of forms) {
      const found = (await run(`search ${form}`)).markdown ?? '';
      for (const stored of forms) expect(found).toContain(`Likes ${stored}.`);
    }
  });

  it('search finds facts and past conversations', async () => {
    journal.addRecord({ text: 'Has been to Kyoto.', source: 'user' });
    storeEpisode({
      sessionId: 'feedbeef99',
      title: 'Kyoto trip',
      summary: 'Planned a week in Kyoto.',
      topics: ['kyoto'],
      mode: 'chat',
      cwd: '/',
      at: 1,
    });
    const out = (await run('search kyoto')).markdown ?? '';
    expect(out).toContain('- Has been to Kyoto. `#1`');
    expect(out).toContain('**Past conversations**');
    expect(out).toContain('`feedbeef` Kyoto trip — Planned a week in Kyoto.');
    expect((await run('search')).notice?.text).toBe('Usage: /memory search <text>');
  });

  it('edit changes a fact', async () => {
    journal.addRecord({ text: 'Likes tea.', source: 'user' });
    expect((await run('edit 1 Likes green tea.')).notice).toEqual({ text: 'Changed #1: Likes green tea.', tone: 'ok' });
    expect(journal.activeRecords()[0].text).toBe('Likes green tea.');
    expect((await run('edit 99 x')).notice).toEqual({ text: 'No memory #99. /memory lists them.', tone: 'error' });
    expect((await run('edit 1')).notice?.tone).toBe('error');
  });

  it('forget removes a fact from what quail uses', async () => {
    journal.addRecord({ text: 'Likes tea.', source: 'user' });
    expect((await run('forget #1')).notice).toEqual({ text: 'Forgot #1. /memory undo brings it back.', tone: 'ok' });
    expect(journal.activeRecords()).toEqual([]);
    expect((await run('forget 1')).notice?.tone).toBe('error');
  });

  it('undo reverses the newest change and says what it was', async () => {
    const old = journal.addRecord({ text: 'Lives in Porto.', source: 'user' });
    journal.supersedeRecord(old.uid, { text: 'Lives in Lisbon.', source: 'auto' });
    expect((await run('undo')).notice).toEqual({ text: 'Undid the update to "Lives in Porto."', tone: 'ok' });
    expect(journal.activeRecords().map((r) => r.text)).toEqual(['Lives in Porto.']);
    await run('undo');
    expect((await run('undo')).notice).toEqual({ text: 'Nothing to undo.', tone: 'info' });
  });

  it('undo says the words as they were saved: every surface shows this line as plain text', async () => {
    journal.addRecord({ text: 'Likes *green* tea, `strong`.', source: 'user' });
    expect((await run('undo')).notice?.text).toBe('Undid saving "Likes *green* tea, `strong`."');
  });

  it('history shows every change to a fact', async () => {
    const r = journal.addRecord({ text: 'Likes tea.', source: 'user' });
    journal.editRecord(r.uid, 'Likes green tea.');
    journal.forgetRecord(r.uid);
    const out = (await run('history 1')).markdown ?? '';
    expect(out).toMatch(
      /\*\*History of #1\*\*\n- .* added: Likes tea\.\n- .* edited: Likes green tea\.\n- .* forgotten: Likes green tea\./,
    );
  });

  it('profile shows the profile, and rebuild refreshes it', async () => {
    expect((await run('profile')).markdown).toMatch(/No profile yet/);
    storeProfile({
      sections: { identity: 'A nurse.', work: '', preferences: 'Metric.', people: '', routines: '', goals: '' },
      builtAt: Date.UTC(2026, 11, 12),
      fromEvents: 0,
    });
    const out = (await run('profile')).markdown ?? '';
    expect(out).toContain('**Identity**: A nurse.');
    expect(out).toContain('**Preferences**: Metric.');
    expect(out).not.toContain('Work');
    client.complete.mockImplementation(async (_h: string, req: { messages: Message[] }) =>
      /profile of the user/.test(String(req.messages[0].content))
        ? JSON.stringify({ identity: 'A nurse in Leeds.' })
        : '',
    );
    // A rebuild reads the facts: with none it stores an empty profile without asking the model.
    journal.addRecord({ text: 'Is a nurse in Leeds.', kind: 'identity', source: 'user' });
    expect((await run('profile rebuild')).markdown).toContain('**Identity**: A nurse in Leeds.');
  });

  it('people lists who memories mention', async () => {
    const a = journal.addRecord({ text: 'Has a beagle named Pepper.', source: 'user' });
    const b = journal.addRecord({ text: 'Walks Pepper daily.', source: 'user' });
    linkEntities(a.uid, [{ name: 'Pepper', kind: 'pet' }]);
    linkEntities(b.uid, [{ name: 'Pepper', kind: 'pet' }]);
    expect((await run('people')).markdown).toBe('**People and things**\n\n- Pepper _(pet, 2 memories)_');
  });

  it('an unknown subcommand says what there is', async () => {
    expect((await run('frobnicate')).notice?.text).toMatch(/^Unknown: \/memory frobnicate\. Try /);
  });
});

describe('export and import', () => {
  it('export then import into an empty database gives the same active records', async () => {
    const old = journal.addRecord({ text: 'Lives in Porto.', kind: 'identity', source: 'user' });
    journal.supersedeRecord(old.uid, { text: 'Lives in Lisbon.', kind: 'identity', source: 'auto' });
    const gone = journal.addRecord({ text: 'Likes tea.', source: 'user' });
    journal.forgetRecord(gone.uid);
    journal.addRecord({ text: 'Has a beagle.', kind: 'relationship', source: 'tool', sensitive: true });
    const file = join(mkdtempSync(join(tmpdir(), 'quail-export-')), 'memory.jsonl');
    writeFileSync(file, exportJournal());
    const shape = () =>
      journal
        .activeRecords()
        .map(({ uid, text, kind, source, sensitive, status }) => ({ uid, text, kind, source, sensitive, status }))
        .sort((x, y) => x.text.localeCompare(y.text));
    const before = shape();

    store.closeDb();
    store.getDb(tempDb());
    expect(importJournal(readFileSync(file, 'utf8'))).toEqual({ applied: 6, duplicates: 0, skipped: 0 });
    expect(shape()).toEqual(before);
    expect(journal.unsyncedEvents()).toHaveLength(6);
  });

  it('import twice changes nothing', async () => {
    journal.addRecord({ text: 'Likes tea.', source: 'user' });
    const text = exportJournal();
    store.closeDb();
    store.getDb(tempDb());
    importJournal(text);
    expect(importJournal(text)).toEqual({ applied: 0, duplicates: 1, skipped: 0 });
    expect(journal.activeRecords()).toHaveLength(1);
  });

  it('skips lines that are not events', () => {
    expect(importJournal('not json\n{"uid": 3}\n\n')).toEqual({ applied: 0, duplicates: 0, skipped: 2 });
  });
});

describe('quail memory', () => {
  /** What the command prints in a shell, on either stream. */
  async function shell(...words: string[]): Promise<string> {
    const { memoryCommand } = await import('../src/cli/memory');
    let said = '';
    const log = vi.spyOn(console, 'log').mockImplementation((text) => void (said += `${text}\n`));
    const err = vi.spyOn(process.stderr, 'write').mockImplementation((text) => {
      said += String(text);
      return true;
    });
    const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as never);
    try {
      await memoryCommand(config(), { rest: words } as never).catch((e: Error) => {
        if (e.message !== 'exit 1') throw e;
      });
    } finally {
      for (const spy of [log, err, exit]) spy.mockRestore();
    }
    // Printed at the width of the terminal, so a command can be broken over two lines.
    return stripVTControlCharacters(said).replace(/\s+/g, ' ').trim();
  }

  it.each([
    ['undo 99', '✗ No memory 99. quail memory list shows them.'],
    ['forget 99', '✗ No memory 99 to forget. quail memory list shows them.'],
    ['history 99', '✗ No memory 99. quail memory list shows them.'],
    ['edit 99 x', '✗ No memory #99. quail memory list shows them.'],
    ['edit', '✗ Usage: quail memory edit <id> <new text>'],
    ['search', '✗ Usage: quail memory search <text>'],
    [
      'profile',
      'No profile yet. quail builds one once it knows a few things about you (quail memory profile rebuild).',
    ],
  ])('answers %s with a command the shell takes', async (line, answer) => {
    expect(await shell(...line.split(' '))).toBe(answer);
  });

  it('lists its own actions for one it does not know', async () => {
    const said = await shell('frobnicate');
    expect(said).toMatch(/^✗ Unknown: quail memory frobnicate\. Try quail memory list · add <fact> · search <text> · /);
    expect(said).toMatch(/export \[path\] · import <path>/);
  });

  it('names them in its lists too', async () => {
    journal.addRecord({ text: 'Likes tea.', source: 'user' });
    expect(await shell()).toContain('What I remember (quail memory forget <id>, quail memory undo)');
    expect(await shell('forget', '1')).toBe('Forgot #1. quail memory undo brings it back.');
    for (let i = 0; i < 501; i++) journal.addRecord({ text: `Fact number ${i}.`, source: 'user' });
    expect(await shell('list')).toContain(
      'These are the newest 500 of 501. quail memory search <text> looks through all of them.',
    );
  });
});

describe('quail memory export and import', () => {
  it('writes the journal to a file and reads it back into another database', async () => {
    const { memoryCommand } = await import('../src/cli/memory');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      journal.addRecord({ text: 'Likes tea.', source: 'user' });
      const file = join(mkdtempSync(join(tmpdir(), 'quail-cli-export-')), 'm.jsonl');
      await memoryCommand(config(), { rest: ['export', file] } as never);
      expect(log).toHaveBeenLastCalledWith(`Wrote 1 memory events to ${file}`);
      store.closeDb();
      store.getDb(tempDb());
      await memoryCommand(config(), { rest: ['import', file] } as never);
      expect(log).toHaveBeenLastCalledWith('Imported 1 memory events (0 already here)');
      expect(journal.activeRecords().map((r) => r.text)).toEqual(['Likes tea.']);
    } finally {
      log.mockRestore();
    }
  });
});
