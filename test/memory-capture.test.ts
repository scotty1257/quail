import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from 'ollama';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { held } from './fake-ollama';
import { typedMessage } from './helpers';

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
const capture = await import('../src/memory/capture');
const { exitSteps } = await import('../src/interaction/lifecycle');
const { localProvider } = await import('../src/llm/providers');
const unloading = await import('../src/models/unloading');
const { recentEpisodes } = await import('../src/memory/episodes');
const { LabelGuard } = await import('../src/agent/labels');

type Capture = 'auto' | 'ask' | 'off';
const config = (mode: Capture = 'auto', embed = '') => {
  const c = structuredClone(DEFAULTS);
  c.memory.capture = mode;
  c.models.embed = embed;
  return c;
};

/** Answer each kind of fast-model call by its system prompt. */
function replies(r: { facts?: string[]; compare?: object }) {
  client.complete.mockImplementation(async (_host: string, req: { messages: Message[] }) => {
    const system = String(req.messages[0].content);
    if (/what a personal assistant should remember/.test(system)) return JSON.stringify({ facts: r.facts ?? [] });
    if (/maintain a list of facts/.test(system))
      return JSON.stringify(r.compare ?? { match: 0, relation: 'different' });
    if (/sort facts/.test(system)) return JSON.stringify({ kind: 'fact', sensitive: false, entities: [] });
    return '';
  });
}

const chat = (id: string, ...userLines: string[]) => ({
  id,
  mode: 'chat' as const,
  cwd: tmpdir(),
  holdsMoney: false,
  messages: userLines.flatMap((content): Message[] => [
    typedMessage(content),
    { role: 'assistant', content: 'Noted.' },
  ]),
});

const askedToExtract = () =>
  client.complete.mock.calls.filter((call) =>
    /what a personal assistant should remember/.test(String(call[1].messages[0].content)),
  ).length;

beforeEach(() => {
  store.closeDb();
  store.getDb(join(mkdtempSync(join(tmpdir(), 'quail-capture-')), 'quail.db'));
  memory.resetEmbedState();
  client.embed.mockReset().mockResolvedValue(undefined);
  client.listModels.mockReset().mockResolvedValue([]);
  client.complete.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
  store.closeDb();
});

describe('captureFromSession', () => {
  it('does not put its cursor back past a cut made while it was reading', async () => {
    const s = chat('cut-under', 'I am a nurse in Leeds.', 'I moved to York.', 'And I like tea.');
    let release = () => {};
    const reading = new Promise<void>((r) => {
      release = r;
    });
    client.complete.mockImplementation(async () => {
      await reading;
      return JSON.stringify({ facts: [] });
    });
    const capturing = capture.captureFromSession(config(), s);
    await vi.waitFor(() => expect(client.complete).toHaveBeenCalled());
    // /delete 2 lands while the fast model reads the six messages: two are left.
    s.messages.splice(2);
    capture.trimCapture(s.id, 2);
    release();
    await capturing;
    expect(journal.capturedUpto(s.id)).toBe(2);
    // A cut that drops nothing the capture read changes nothing.
    const whole = chat('not-cut', 'I am a nurse in Leeds.');
    replies({ facts: [] });
    await capture.captureFromSession(config(), whole);
    expect(journal.capturedUpto(whole.id)).toBe(2);
  });

  it('captures new facts once', async () => {
    replies({ facts: ['Lives in Leeds.', 'Is a nurse.'] });
    const s = chat('s1', 'I am a nurse in Leeds.');
    const saved = await capture.captureFromSession(config(), s);
    expect(saved.map((r) => r.text).sort()).toEqual(['Is a nurse.', 'Lives in Leeds.']);
    expect(saved.every((r) => r.source === 'auto' && r.sessionId === 's1')).toBe(true);
    client.complete.mockClear();
    expect(await capture.captureFromSession(config(), s)).toEqual([]);
    expect(client.complete).not.toHaveBeenCalled();
  });

  it('reads only what was said since the last capture', async () => {
    replies({ facts: [] });
    const s = chat('s2', 'I am a nurse.');
    await capture.captureFromSession(config(), s);
    s.messages.push(typedMessage('I also keep bees.'), { role: 'assistant', content: 'Nice.' });
    await capture.captureFromSession(config(), s);
    const transcript = String(client.complete.mock.calls.at(-1)?.[1].messages[1].content);
    expect(transcript).toContain('I also keep bees.');
    expect(transcript).not.toContain('I am a nurse.');
  });

  it('never stores a secret', async () => {
    replies({ facts: ['Their API key is sk-live-4f9a8b7c6d5e4f3a.', 'Their password is hunter22.', 'Likes jazz.'] });
    const saved = await capture.captureFromSession(config(), chat('s3', 'my key is sk-live-4f9a8b7c6d5e4f3a'));
    expect(saved.map((r) => r.text)).toEqual(['Likes jazz.']);
    expect(journal.activeRecords().map((r) => r.text)).toEqual(['Likes jazz.']);
  });

  it('a wrong capture is undone', async () => {
    client.embed.mockResolvedValue([[1, 0, 0]]);
    const c = config('auto', 'embeddinggemma');
    replies({ facts: [] });
    await memory.saveMemory(c, 'Lives in Porto.');
    replies({ facts: ['Lives in Lisbon.'], compare: { match: 1, relation: 'update' } });
    await capture.captureFromSession(c, chat('s4', 'We moved to Lisbon.'));
    expect(journal.activeRecords().map((r) => r.text)).toEqual(['Lives in Lisbon.']);
    journal.undoLastEvent(journal.deviceName());
    expect(journal.activeRecords().map((r) => r.text)).toEqual(['Lives in Porto.']);
  });

  it('off saves nothing', async () => {
    replies({ facts: ['Likes jazz.'] });
    expect(await capture.captureFromSession(config('off'), chat('s5', 'I like jazz.'))).toEqual([]);
    expect(client.complete).not.toHaveBeenCalled();
  });

  it('skips harness messages', async () => {
    replies({ facts: [] });
    const s = chat('s6', '[automatic check] npm test failed', 'I like jazz.');
    await capture.captureFromSession(config(), s);
    const transcript = String(client.complete.mock.calls.at(-1)?.[1].messages[1].content);
    expect(transcript).not.toContain('automatic check');
  });

  it('in code mode, saves what it is asked to remember', async () => {
    replies({ facts: ['Prefers tabs.'] });
    const s = { ...chat('s7', 'Remember that I prefer tabs.'), mode: 'code' as const };
    expect((await capture.captureFromSession(config(), s)).map((r) => r.text)).toEqual(['Prefers tabs.']);
  });
});

describe('scheduleCapture', () => {
  it('captures 20 seconds after a turn ends', async () => {
    vi.useFakeTimers();
    replies({ facts: ['Likes jazz.'] });
    const onSaved = vi.fn();
    capture.scheduleCapture(config(), chat('t1', 'I like jazz.'), onSaved);
    await vi.advanceTimersByTimeAsync(19_000);
    expect(askedToExtract()).toBe(0);
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(onSaved.mock.calls[0][0].map((r: { text: string }) => r.text)).toEqual(['Likes jazz.']);
  });

  it('does not run while a turn is in flight', async () => {
    vi.useFakeTimers();
    replies({ facts: ['Likes jazz.'] });
    const onSaved = vi.fn();
    capture.scheduleCapture(config(), chat('t2', 'I like jazz.'), onSaved);
    await vi.advanceTimersByTimeAsync(10_000);
    capture.cancelCapture('t2'); // the owner sent another message
    await vi.advanceTimersByTimeAsync(30_000);
    expect(onSaved).not.toHaveBeenCalled();
    expect(askedToExtract()).toBe(0);
  });

  it('does nothing when capture is not auto', async () => {
    vi.useFakeTimers();
    replies({ facts: ['Likes jazz.'] });
    const onSaved = vi.fn();
    capture.scheduleCapture(config('ask'), chat('t3', 'I like jazz.'), onSaved);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('flushCapture runs a pending capture now', async () => {
    vi.useFakeTimers();
    replies({ facts: ['Likes jazz.'] });
    const onSaved = vi.fn();
    capture.scheduleCapture(config(), chat('t4', 'I like jazz.'), onSaved);
    await capture.flushCapture('t4');
    expect(onSaved).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(onSaved).toHaveBeenCalledTimes(1);
  });
});

describe('scheduleCapture once the owner unloaded the model', () => {
  let loadedAgain = () => {};
  beforeEach(() => {
    vi.useFakeTimers();
    replies({ facts: ['Lives in Leeds.'] });
    loadedAgain = unloading.noteLoadedAgain;
    unloading.beginUnload()(true);
  });
  afterEach(() => loadedAgain());

  it('leaves the model out, and captures once something has loaded one again', async () => {
    const saved = vi.fn();
    capture.scheduleCapture(config(), chat('left-out', 'I live in Leeds.'), saved);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(client.complete).not.toHaveBeenCalled();
    loadedAgain();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(saved).toHaveBeenCalledOnce();
  });

  it('doesn’t load it as quail stops either: what was said is read when the conversation goes on', async () => {
    const s = chat('stopped-out', 'I live in Leeds.');
    capture.scheduleCapture(config(), s, vi.fn());
    await capture.flushAllCaptures('as long as it takes');
    expect(client.complete).not.toHaveBeenCalled();
    expect(journal.capturedUpto(s.id)).toBe(0);
    capture.cancelCapture(s.id);
  });

  it('goes on when a hosted model reads for it, which takes no memory here', async () => {
    const c = config();
    c.models.fast = 'openrouter/some/model';
    const saved = vi.fn();
    capture.scheduleCapture(c, chat('hosted-reads', 'I live in Leeds.'), saved);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(saved).toHaveBeenCalledOnce();
  });
});

describe('a conversation deleted by another quail, as `quail sessions rm` in a terminal is', () => {
  const saved = (id: string, ...more: string[]) => {
    const s = chat(id, 'I live in Leeds.', ...more);
    store.saveSession({ id, mode: 'chat', model: 'm', cwd: s.cwd, title: 'T' }, s.messages);
    return s;
  };

  it('is not read by the capture that waits', async () => {
    vi.useFakeTimers();
    replies({ facts: ['Lives in Leeds.'] });
    const [gone, kept] = [saved('deleted-waiting'), saved('kept-waiting')];
    for (const s of [gone, kept]) capture.scheduleCapture(config(), s, vi.fn());
    store.deleteSessions([gone.id]);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(askedToExtract()).toBe(1);
    expect(journal.activeRecords().map((r) => r.sessionId)).toEqual([kept.id]);
    expect(capture.captureScheduled(gone.id)).toBe(false);
  });

  it('is forgotten while the owner has the model unloaded', async () => {
    vi.useFakeTimers();
    vi.stubEnv('QUAIL_DATA_DIR', mkdtempSync(join(tmpdir(), 'quail-capture-')));
    unloading.beginUnload()(true);
    const s = saved('deleted-unloaded');
    capture.scheduleCapture(config(), s, vi.fn());
    await vi.advanceTimersByTimeAsync(20_000);
    expect(capture.captureScheduled(s.id)).toBe(true);
    store.deleteSessions([s.id]);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(capture.captureScheduled(s.id)).toBe(false);
    unloading.noteLoadedAgain();
    await capture.flushAllCaptures();
    expect(client.complete).not.toHaveBeenCalled();
  });

  it('gets no summary when it is deleted while that is written', async () => {
    const s = saved('deleted-summing', 'It is raining.', 'What is a wren?');
    const summary = JSON.stringify({ title: 'Leeds', summary: 'About Leeds.', topics: ['leeds'] });
    client.complete.mockImplementation(async (_host: string, req: { messages: Message[] }) => {
      if (!/Summarise this conversation/.test(String(req.messages[0].content))) return '{"facts":[]}';
      store.deleteSessions([s.id]);
      return summary;
    });
    capture.scheduleCapture(config(), s, vi.fn());
    await capture.flushAllCaptures();
    expect(client.complete).toHaveBeenCalledTimes(2);
    expect(recentEpisodes(5)).toEqual([]);
  });

  it('leaves nothing behind when it is deleted while the model reads it', async () => {
    vi.useFakeTimers();
    const s = saved('deleted-reading');
    const { until, release } = held();
    client.complete.mockImplementation(async () => {
      await until;
      return JSON.stringify({ facts: ['Lives in Leeds.'] });
    });
    const onSaved = vi.fn();
    capture.scheduleCapture(config(), s, onSaved);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(client.complete).toHaveBeenCalledOnce();
    store.deleteSessions([s.id]);
    release();
    await capture.flushAllCaptures();
    expect(client.complete).toHaveBeenCalledOnce();
    expect(journal.activeRecords()).toEqual([]);
    expect(journal.capturedUpto(s.id)).toBe(0);
    expect(onSaved).not.toHaveBeenCalled();
  });
});

describe('flushAllCaptures, as quail stops', () => {
  it('runs every waiting capture now, and waits for one that is already reading', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    replies({ facts: ['Likes jazz.'] });
    const saved: string[] = [];
    const note = (id: string) => () => void saved.push(id);
    capture.scheduleCapture(config(), chat('reading', 'I like jazz.'), note('reading'));
    await vi.advanceTimersByTimeAsync(20_000);
    replies({ facts: ['Keeps bees.'] });
    capture.scheduleCapture(config(), chat('waiting', 'I keep bees.'), note('waiting'));
    await capture.flushAllCaptures();
    expect(saved.sort()).toEqual(['reading', 'waiting']);
    expect(
      journal
        .activeRecords()
        .map((r) => r.text)
        .sort(),
    ).toEqual(['Keeps bees.', 'Likes jazz.']);
  });

  it('waits past its limit when asked to: a second ctrl+c leaves the terminal at once', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let answer = (_: string) => {};
    client.complete.mockImplementation(() => new Promise<string>((resolve) => (answer = resolve)));
    capture.scheduleCapture(config(), chat('slow', 'I like jazz.'), () => {});
    let done = false;
    const flushed = capture.flushAllCaptures('as long as it takes').then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(capture.CAPTURE_EXIT_MS + 1);
    expect([done, capture.capturesUnfinished()]).toEqual([false, true]);
    client.complete.mockResolvedValue('');
    answer('');
    await flushed;
    expect(capture.capturesUnfinished()).toBe(false);
  });

  it('gives up after its limit when the model does not answer', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    client.complete.mockImplementation(() => new Promise(() => {}));
    capture.scheduleCapture(config(), chat('stuck', 'I like jazz.'), () => {});
    let done = false;
    const flushed = capture.flushAllCaptures().then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(capture.CAPTURE_EXIT_MS - 1);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await flushed;
    // Nothing waits: there is nothing to give up on.
    capture.cancelCapture('stuck');
  });

  it('saves the facts before it writes what the conversation was about, which can take the rest of the limit', async () => {
    client.complete.mockImplementation(async (_host: string, req: { messages: Message[] }) => {
      const system = String(req.messages[0].content);
      if (/Summarise this conversation/.test(system)) return new Promise(() => {});
      if (/what a personal assistant should remember/.test(system)) return JSON.stringify({ facts: ['Likes jazz.'] });
      return '';
    });
    void capture.captureFromSession(config(), chat('long', 'Hello.', 'And you?', 'I like jazz.'));
    await vi.waitFor(() => expect(journal.activeRecords().map((r) => r.text)).toEqual(['Likes jazz.']));
    // Read, whatever becomes of the summary: read again, a fact the owner forgets meanwhile would come back.
    await vi.waitFor(() => expect(journal.capturedUpto('long')).toBe(6));
  });
});

describe('scheduleCapture across /clear', () => {
  /** A session whose clear() empties its messages and gives it a new id, as Session.clear does. */
  const clearable = () => {
    const s = chat('old', 'Remember that I am allergic to penicillin.');
    return Object.assign(s, {
      clear() {
        s.id = 'new';
        s.messages = [];
      },
    });
  };

  it('still captures what was said before it, under the old conversation', async () => {
    vi.useFakeTimers();
    replies({ facts: ['Is allergic to penicillin.'] });
    const s = clearable();
    const onSaved = vi.fn();
    capture.scheduleCapture(config(), s, onSaved);
    await vi.advanceTimersByTimeAsync(5_000);
    s.clear();
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(journal.activeRecords().map((r) => [r.text, r.sessionId])).toEqual([['Is allergic to penicillin.', 'old']]);
  });

  it('does not mix the new conversation into it, and the new one captures on its own', async () => {
    vi.useFakeTimers();
    replies({ facts: ['Likes jazz.'] });
    const s = clearable();
    capture.scheduleCapture(config(), s, vi.fn());
    s.clear();
    s.messages = [typedMessage('I like jazz.')];
    await vi.advanceTimersByTimeAsync(30_000);
    const asked = client.complete.mock.calls
      .filter((c) => /what a personal assistant should remember/.test(String(c[1].messages[0].content)))
      .map((c) => JSON.stringify(c[1].messages));
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain('penicillin');
    expect(asked[0]).not.toContain('I like jazz');
    expect(capture.captureScheduled('new')).toBe(false);
  });
});

describe('scheduleCapture across a /clear that keeps the id', () => {
  /** A session whose clear() empties its messages and keeps its id, as a client's /clear does. */
  const keeping = () => {
    const s = chat('live', 'Remember that I am allergic to penicillin.');
    return Object.assign(s, {
      clear() {
        s.messages = [];
      },
    });
  };

  it('captures what was said before it under the archived id, and leaves the live id to the new conversation', async () => {
    vi.useFakeTimers();
    replies({ facts: ['Is allergic to penicillin.'] });
    const s = keeping();
    const onSaved = vi.fn();
    capture.scheduleCapture(config(), s, onSaved);
    await vi.advanceTimersByTimeAsync(5_000);
    // A cursor left on the live id (a capture that finished and has not been moved) must not reach the new conversation.
    journal.setCapturedUpto('live', 5);
    capture.reassignCapture('live', 'archived');
    expect(capture.captureScheduled('live')).toBe(false);
    expect(capture.captureScheduled('archived')).toBe(true);
    s.clear();
    s.messages = [typedMessage('I like jazz.')];
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(journal.activeRecords().map((r) => [r.text, r.sessionId])).toEqual([
      ['Is allergic to penicillin.', 'archived'],
    ]);
    // The new conversation was not read into the old one's capture, and its cursor is back at the start.
    expect(journal.capturedUpto('live')).toBe(0);
    expect(journal.capturedUpto('archived')).toBe(2);
  });

  it('moves the cursor of one that is reading at that moment', async () => {
    let answer = (_reply: string) => {};
    client.complete.mockImplementation(() => new Promise<string>((resolve) => (answer = resolve)));
    const reading = capture.captureFromSession(config(), chat('live', 'Remember that I am allergic to penicillin.'));
    await vi.waitFor(() => expect(client.complete).toHaveBeenCalled());
    capture.reassignCapture('live', 'archived');
    replies({ facts: [] });
    answer(JSON.stringify({ facts: [] }));
    await reading;
    expect(journal.capturedUpto('archived')).toBe(2);
    expect(journal.capturedUpto('live')).toBe(0);
  });

  it('resets the cursor of the id the conversation keeps', async () => {
    journal.setCapturedUpto('live', 8);
    capture.reassignCapture('live', 'archived');
    expect(journal.capturedUpto('live')).toBe(0);
  });
});

describe('the capture of a conversation saved under another id than its session, as a second copy is', () => {
  const copied = () => {
    const s = { ...chat('session', 'Remember that I am allergic to penicillin.'), savedId: 'copy' };
    return Object.assign(s, { conversation: { view: { messages: s.messages } }, labels: new LabelGuard() });
  };

  it('is cancelled by the next turn of its session', () => {
    vi.useFakeTimers();
    capture.scheduleCapture(config(), capture.liveSource(copied()), vi.fn());
    expect(capture.captureScheduled('session')).toBe(true);
    capture.cancelCapture('session');
    expect(capture.captureScheduled('session')).toBe(false);
  });

  it('is kept with the copy, also after /clear moved what is saved under the id of its session', async () => {
    vi.useFakeTimers();
    replies({ facts: ['Is allergic to penicillin.'] });
    journal.setCapturedUpto('session', 9);
    const s = copied();
    const onSaved = vi.fn();
    capture.scheduleCapture(config(), capture.liveSource(s), onSaved);
    capture.reassignCapture('session', 'archived');
    s.savedId = 'session';
    s.conversation.view.messages = [];
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(journal.activeRecords().map((r) => [r.text, r.sessionId])).toEqual([['Is allergic to penicillin.', 'copy']]);
    expect(journal.capturedUpto('copy')).toBe(2);
    expect(journal.capturedUpto('session')).toBe(0);
    expect(journal.capturedUpto('archived')).toBe(0);
  });
});

describe('looksSecret', () => {
  it('spots keys, tokens and passwords, and passes ordinary facts', () => {
    for (const s of [
      'Their API key is sk-live-4f9a8b7c6d5e4f3a.',
      'GitHub token ghp_abcdefghijklmnopqrstuvwx.',
      'Their password is hunter22.',
      'Keeps SSH keys in ~/.ssh/id_ed25519.',
      'Copies quail.db and ~/.aws/config every week.',
    ])
      expect(capture.looksSecret(s), s).toBe(true);
    for (const s of [
      ...['Likes jazz.', 'Has a beagle named Pepper.', 'Works on password managers.'],
      'quail keeps its conversations in ~/.local/share/quail/quail.db.',
      'Backs up money.db and money-backups by hand.',
      'Prompts are saved in ~/.local/share/quail/history.jsonl.',
    ])
      expect(capture.looksSecret(s), s).toBe(false);
  });

  it('passes a fact that says where something private is, since that is no secret', () => {
    for (const s of [
      'My mail archive is in ~/Library/Mail/V10.',
      'The app stores its data in ~/Library/Application Support/Arc.',
      'Quail keeps its database in ~/.local/share/quail/quail.db.',
    ])
      expect(capture.looksSecret(s), s).toBe(false);
  });
});

describe('the notice and the exit review', () => {
  it('says how many and how to undo', () => {
    expect(capture.captureNotice([{}, {}])).toBe(
      'Remembered 2 things about you. /memory undo takes back the last one; run it 2 times to take them all back.',
    );
    expect(capture.captureNotice([{}])).toBe('Remembered 1 thing about you. /memory undo takes it back.');
  });

  it('ask keeps the exit review', () => {
    expect(exitSteps({ busy: false, mode: 'chat', userTurns: 2, capture: 'ask' }).offerMemories).toBe(true);
    expect(exitSteps({ busy: false, mode: 'chat', userTurns: 2, capture: 'auto' }).offerMemories).toBe(false);
    expect(exitSteps({ busy: false, mode: 'chat', userTurns: 2, capture: 'off' }).offerMemories).toBe(false);
  });
});

describe("the model a capture uses, on quail's own router", () => {
  /** Two models of a router that holds one at a time: another one for a capture would unload the conversation's. */
  const onRouter = () => {
    const c = config();
    c.providers = { ...c.providers, local: localProvider(c.local.port) };
    c.models.fast = 'local/fast';
    return c;
  };
  const asked = () => client.complete.mock.calls.map((call) => call[1].model);
  const talk = () => {
    const s = chat('routed', 'I moved to Lisbon.', 'I like jazz.', 'I keep bees.');
    const live = { conversation: { view: { messages: s.messages } }, labels: new LabelGuard() };
    return { ...s, model: 'local/first', ...live };
  };

  it("is the session's for every step, the summary and the profile included", async () => {
    const c = onRouter();
    for (const text of ['Lives in Porto.', 'Is a nurse.', 'Plays chess.', 'Runs.', 'Has a cat.'])
      journal.addRecord({ text, source: 'user' });
    replies({ facts: ['Lives in Porto by the river.'] });
    capture.scheduleCapture(c, capture.liveSource(talk()), vi.fn());
    await capture.flushCapture('routed');
    const systems = client.complete.mock.calls.map((call) => String(call[1].messages[0].content)).join('\n');
    expect(systems).toMatch(/what a personal assistant should remember/);
    expect(systems).toMatch(/maintain a list of facts/);
    expect(systems).toMatch(/sort facts/);
    expect(systems).toMatch(/profile of the user/);
    expect(asked().length).toBeGreaterThanOrEqual(5);
    expect(new Set(asked())).toEqual(new Set(['local/first']));
  });

  it('keeps with its summary what the session has read when the capture runs, not when it was scheduled', async () => {
    client.complete.mockResolvedValue(JSON.stringify({ title: 'Bees', summary: 'About bees.', topics: ['bees'] }));
    const s = talk();
    capture.scheduleCapture(onRouter(), capture.liveSource(s), vi.fn());
    s.labels.note({ writers: ['mail:ana@example.com'], holds: { mail: ['ana@example.com'] } });
    await capture.flushCapture('routed');
    expect(recentEpisodes().map((e) => e.label)).toEqual([s.labels.toSave]);
    expect(s.labels.toSave).toContain('mail:ana@example.com');
  });

  it('is the one the session has when the capture runs, not when it was scheduled', async () => {
    replies({ facts: [] });
    const s = talk();
    capture.scheduleCapture(onRouter(), capture.liveSource(s), vi.fn());
    s.model = 'local/second';
    await capture.flushCapture('routed');
    expect(new Set(asked())).toEqual(new Set(['local/second']));
  });
});
