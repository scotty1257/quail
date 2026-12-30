import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from 'ollama';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const client = vi.hoisted(() => ({
  embed: vi.fn(),
  listModels: vi.fn(),
  complete: vi.fn(),
}));
vi.mock('../src/llm/client', () => client);

const { DEFAULTS } = await import('../src/config');
const { localProvider } = await import('../src/llm/providers');
const store = await import('../src/store/db');
const journal = await import('../src/store/memory');
const memory = await import('../src/memory');
const profile = await import('../src/memory/profile');

const config = () => structuredClone(DEFAULTS);

const SECTIONS = {
  identity: 'Sam, a nurse in Leeds.',
  work: 'Builds a terminal assistant called quail in TypeScript.',
  preferences: 'Metric units. Short answers.',
  people: 'Has a beagle named Pepper.',
  routines: 'Runs on Sundays.',
  goals: 'A half marathon in spring.',
};

function replies(sections: object = SECTIONS) {
  client.complete.mockImplementation(async (_host: string, req: { messages: Message[] }) => {
    const system = String(req.messages[0].content);
    if (/profile of the user/.test(system)) return JSON.stringify(sections);
    return '';
  });
}

beforeEach(() => {
  store.closeDb();
  store.getDb(join(mkdtempSync(join(tmpdir(), 'quail-profile-')), 'quail.db'));
  memory.resetEmbedState();
  client.embed.mockReset().mockResolvedValue(undefined);
  client.listModels.mockReset().mockResolvedValue([]);
  client.complete.mockReset();
});
afterEach(() => store.closeDb());

describe('the profile', () => {
  it('builds six sections from memories', async () => {
    for (const text of ['Is a nurse in Leeds.', 'Prefers metric units.', 'Has a beagle named Pepper.'])
      journal.addRecord({ text, source: 'user' });
    replies();
    const p = await profile.rebuildProfile(config());
    expect(Object.keys(p.sections)).toEqual([...profile.PROFILE_SECTIONS]);
    expect(p.sections.people).toBe('Has a beagle named Pepper.');
    expect(p.fromEvents).toBe(3);
    expect(profile.storedProfile()).toEqual(p);
    const sent = String(client.complete.mock.calls[0][1].messages[1].content);
    expect(sent).toContain('Prefers metric units.');
  });

  it('keeps missing sections empty and refuses a reply that is not a profile', async () => {
    journal.addRecord({ text: 'Is a nurse.', source: 'user' });
    replies({ identity: 'A nurse.' });
    expect((await profile.rebuildProfile(config())).sections.goals).toBe('');
    replies({ identity: 7 });
    await expect(profile.rebuildProfile(config())).rejects.toThrow(/profile/);
  });

  it('with nothing remembered builds an empty profile without asking the model', async () => {
    const p = await profile.rebuildProfile(config());
    expect(Object.values(p.sections).every((text) => text === '')).toBe(true);
    expect(profile.storedProfile()).toEqual(p);
    expect(client.complete).not.toHaveBeenCalled();
  });

  it('clears an old profile once every fact is forgotten', async () => {
    const r = journal.addRecord({ text: 'Is a nurse in Leeds.', source: 'user' });
    replies();
    await profile.rebuildProfile(config());
    journal.forgetRecord(r.uid);
    expect((await profile.rebuildProfile(config())).sections.identity).toBe('');
  });

  it('says which fast model failed and what to check when it cannot be reached', async () => {
    journal.addRecord({ text: 'Is a nurse.', source: 'user' });
    client.complete.mockRejectedValue(new Error("Can't reach Ollama at http://127.0.0.1:11434."));
    const c = config();
    c.models.fast = 'tiny-model';
    const failure = profile.rebuildProfile(c);
    await expect(failure).rejects.toThrow(/fast model \(tiny-model\)/);
    await expect(failure).rejects.toThrow(/Can't reach Ollama/);
    await expect(failure).rejects.toThrow(/models\.fast/);
  });

  it("names the session's model when that was asked, and says how to switch it", async () => {
    journal.addRecord({ text: 'Is a nurse.', source: 'user' });
    const c = config();
    c.providers = { ...c.providers, local: localProvider(c.local.port) };
    c.models.fast = 'local/fast';
    client.complete.mockRejectedValue(new Error('Compute error.'));
    const failure = profile.rebuildProfile(c, 'local/chat');
    await expect(failure).rejects.toThrow(
      /^The model in use \(local\/chat\) couldn't build the profile\. Compute error\./,
    );
    await expect(failure).rejects.toThrow(/Switch with \/model, then try again\.$/);
    replies({ identity: 7 });
    const unread = profile.rebuildProfile(c, 'local/chat');
    await expect(unread).rejects.toThrow(/^The model in use \(local\/chat\) didn't return a profile\./);
    await expect(unread).rejects.not.toThrow(/models\.fast/);
  });

  it('is stale after five memory events', async () => {
    replies();
    expect(profile.profileIsStale()).toBe(false);
    for (let i = 0; i < 5; i++) journal.addRecord({ text: `Fact ${i}.`, source: 'user' });
    expect(profile.profileIsStale()).toBe(true);
    await profile.rebuildProfile(config());
    expect(profile.profileIsStale()).toBe(false);
    for (let i = 0; i < 4; i++) journal.addRecord({ text: `More ${i}.`, source: 'user' });
    expect(profile.profileIsStale()).toBe(false);
    journal.addRecord({ text: 'One more.', source: 'user' });
    expect(profile.profileIsStale()).toBe(true);
  });

  it('caps the code-mode block at 400 characters', async () => {
    journal.addRecord({ text: 'x', source: 'user' });
    replies({ ...SECTIONS, work: 'w'.repeat(900), identity: 'i'.repeat(900) });
    await profile.rebuildProfile(config());
    const code = profile.profileForPrompt('code');
    expect(code.length).toBeLessThanOrEqual(400);
    expect(code).toMatch(/^Identity: i+/);
    expect(code).not.toMatch(/Routines|People|Goals/);
    expect(profile.profileForPrompt('chat').length).toBeLessThanOrEqual(1500);
  });

  it('chat takes every section, code and ask only identity, work and preferences', async () => {
    journal.addRecord({ text: 'x', source: 'user' });
    replies();
    await profile.rebuildProfile(config());
    expect(profile.profileForPrompt('chat')).toBe(
      [
        'Identity: Sam, a nurse in Leeds.',
        'Work: Builds a terminal assistant called quail in TypeScript.',
        'Preferences: Metric units. Short answers.',
        'People: Has a beagle named Pepper.',
        'Routines: Runs on Sundays.',
        'Goals: A half marathon in spring.',
      ].join('\n'),
    );
    expect(profile.profileForPrompt('ask')).toBe(
      [
        'Identity: Sam, a nurse in Leeds.',
        'Work: Builds a terminal assistant called quail in TypeScript.',
        'Preferences: Metric units. Short answers.',
      ].join('\n'),
    );
  });

  it('is empty when there is no profile yet', () => {
    expect(profile.storedProfile()).toBeUndefined();
    expect(profile.profileForPrompt('chat')).toBe('');
    expect(profile.profileForPrompt('code')).toBe('');
  });
});

describe('memoriesForPrompt', () => {
  it('marks the memories it returns as used', async () => {
    const r = journal.addRecord({ text: 'Likes tea.', source: 'user' });
    await memory.memoriesForPrompt(config(), 'tea');
    expect(journal.recordByUid(r.uid)?.uses).toBe(1);
  });
});

describe('after a capture', () => {
  it('rebuilds the profile when it is stale', async () => {
    const { scheduleCapture } = await import('../src/memory/capture');
    vi.useFakeTimers();
    try {
      for (let i = 0; i < 5; i++) journal.addRecord({ text: `Fact ${i}.`, source: 'user' });
      replies();
      const s = {
        id: 'p1',
        mode: 'chat',
        cwd: tmpdir(),
        messages: [{ role: 'user', content: 'hello' }],
        holdsMoney: false,
      };
      scheduleCapture(config(), s, () => {});
      await vi.advanceTimersByTimeAsync(21_000);
      await vi.waitFor(() => expect(profile.storedProfile()?.sections.identity).toBe(SECTIONS.identity));
    } finally {
      vi.useRealTimers();
    }
  });
});
