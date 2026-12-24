import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS, loadConfig, parseConfigText } from '../src/config';
import { SessionHub } from '../src/engine/hub';
import type { Frame } from '../src/engine/protocol/frames';
import type { Frame as ReplayFrame } from '../src/interaction/blocks';
import { replay } from '../src/interaction/reduce';
import { trustProject } from '../src/settings';
import { FakeOllama } from './fake-ollama';

/*
 * A project whose .quail/settings.toml can't be read, over the hub: its deny and ask rules are off, and the page and
 * the desktop app have only the conversation to say so in. test/project-trust.test.ts covers the settings themselves.
 */

type RequestFrame = Extract<Frame, { kind: 'request' }>;
type ReplyFrame = Extract<Frame, { kind: 'reply' }>;
type EventFrame = Extract<Frame, { kind: 'event' }>;
type ModelRequest = { messages: { role: string; content: string }[]; tools?: unknown };

const RULES = '[permissions]\ndeny = ["read_file(a.txt)"]\n';
const BROKEN = `${RULES}mode = fake-value\n`;
const RULES_OFF =
  /^quail can't read .*settings\.toml, so this project's deny and ask rules don't apply .*\(line 3, `mode = …`\)/;

const fake = new FakeOllama();
let root = '';
let hub: SessionHub;
let nextId = 0;

beforeAll(() => fake.start());
afterAll(() => fake.close());

const temp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

function newHub(eventBuffer?: number, configIssues?: Config['configIssues']) {
  const models = Object.fromEntries(Object.keys(DEFAULTS.models).map((k) => [k, 'small'])) as Config['models'];
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false },
    models,
    memory: { capture: 'off', remote: '' },
  };
  config.local = { ...config.local, start: false };
  if (configIssues) config.configIssues = configIssues;
  return new SessionHub({ config, roots: [root], ...(eventBuffer ? { eventBuffer } : {}) });
}

beforeEach(async () => {
  await fake.idle();
  fake.reset();
  vi.stubEnv('QUAIL_CONFIG_DIR', temp('quail-hubset-config-'));
  const data = temp('quail-hubset-data-');
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  root = temp('quail-hubset-root-');
  hub = newHub();
});
afterEach(() => hub.closeAll());

function client() {
  const frames: Frame[] = [];
  const conn = hub.attach({ send: (f) => frames.push(f) });
  const events = () => frames.filter((f): f is EventFrame => f.kind === 'event');
  async function result(method: string, params: Record<string, unknown>) {
    const requestId = `r${++nextId}`;
    await conn.handle({ kind: 'request', requestId, method, params } as RequestFrame);
    const reply = frames.find((f): f is ReplyFrame => f.kind === 'reply' && f.requestId === requestId);
    if (!reply?.ok) throw new Error(`${method}: ${reply ? reply.error.message : 'no reply'}`);
    return reply.result as Record<string, unknown>;
  }
  /** The notices in the transcript a page draws from the frames it has: a reset takes the earlier ones away. */
  const notices = () => {
    const drawn = events().map((f) => ({
      seq: f.seq,
      ...(f.event ? { event: f.event } : { controller: f.controller }),
    }));
    return replay(drawn as ReplayFrame[]).blocks.flatMap((b) => (b.kind === 'notice' ? [b.text] : []));
  };
  /** Runs a request that starts a turn and waits until the turn has ended. */
  async function turn(method: string, params: Record<string, unknown>) {
    const ended = () => events().filter((f) => f.controller?.kind === 'turn.ended').length;
    const before = ended();
    await result(method, params);
    await vi.waitFor(() => expect(ended()).toBe(before + 1), { timeout: 15_000 });
  }
  const ask = (sessionId: string, text: string) => turn('turn.submit', { sessionId, text });
  const retry = (sessionId: string) => turn('command.invoke', { sessionId, line: '/retry' });
  return { events, result, notices, ask, retry };
}

function project(settings: string) {
  const dir = join(root, `p${++nextId}`);
  mkdirSync(join(dir, '.quail'), { recursive: true });
  writeFileSync(join(dir, 'a.txt'), 'alpha\n');
  const file = join(dir, '.quail', 'settings.toml');
  const write = (text: string) => writeFileSync(file, text);
  write(settings);
  return { dir, write, remove: () => rmSync(file) };
}

const readsFile = { tool_calls: [{ function: { name: 'read_file', arguments: { path: 'a.txt' } } }] };
const sent = (n: number) => fake.requests[n] as unknown as ModelRequest;

describe('a project settings file quail can’t read, in a page', () => {
  it('is said as the conversation opens, as a warning, and never to the model', async () => {
    const { dir } = project(BROKEN);
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: dir, mode: 'code' })).sessionId as string;
    expect(a.notices()).toEqual([expect.stringMatching(RULES_OFF)]);
    expect(a.notices()[0]).not.toMatch(/\/trust|fake-value/);
    expect(a.events().find((f) => f.event?.type === 'notice')?.event).not.toHaveProperty('tone');

    fake.script = [{ content: 'Hello.' }];
    await a.ask(sessionId, 'hi');
    expect(a.notices()).toHaveLength(1);
    expect(JSON.stringify(sent(0))).not.toMatch(/can't read|deny and ask rules/);
  });

  it('is not said when the file is fine', async () => {
    const a = client();
    await a.result('session.open', { cwd: project(RULES).dir, mode: 'code' });
    expect(a.notices()).toEqual([]);
  });

  it('is said again once /clear has emptied the transcript, and to a page that has to start over', async () => {
    await hub.closeAll();
    hub = newHub(2);
    const { dir } = project(BROKEN);
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: dir, mode: 'code' })).sessionId as string;
    await a.result('command.invoke', { sessionId, line: '/clear' });
    expect(a.notices()).toEqual([expect.stringMatching(RULES_OFF)]);

    fake.script = [{ content: 'Hello.' }];
    await a.ask(sessionId, 'hi');
    const late = client();
    expect((await late.result('session.attach', { sessionId, afterSeq: 0 })).reset).toBe(true);
    expect(late.notices()).toEqual([expect.stringMatching(RULES_OFF)]);
  });

  it('is said when a saved conversation is opened again', async () => {
    const { dir, write } = project(RULES);
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: dir, mode: 'code' })).sessionId as string;
    fake.script = [{ content: 'Hello.' }];
    await a.ask(sessionId, 'hi');
    await hub.closeAll(); // as a restart does
    hub = newHub();
    write(BROKEN);
    const b = client();
    await b.result('session.attach', { sessionId, afterSeq: 0 });
    expect(b.notices().filter((text) => RULES_OFF.test(text))).toHaveLength(1);
  });

  it('is said when a switch of mode finds the file newly broken, and not repeated by the next switch', async () => {
    const { dir, write } = project(RULES);
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: dir, mode: 'code' })).sessionId as string;
    const offs = () => a.notices().filter((text) => RULES_OFF.test(text));
    write(BROKEN);
    await a.result('command.invoke', { sessionId, line: '/work' });
    expect(offs()).toHaveLength(1);
    await a.result('command.invoke', { sessionId, line: '/code' });
    expect(offs()).toHaveLength(1);
  });

  it('is over with the next message after the fix: the rules apply, and the prefix stays as it was', async () => {
    const { dir, write } = project(BROKEN);
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: dir, mode: 'code' })).sessionId as string;
    fake.script = [readsFile, { content: 'It says alpha.' }];
    await a.ask(sessionId, 'read a.txt');
    expect(sent(1).messages.at(-1)?.content).toContain('alpha');

    write(RULES);
    fake.script = [readsFile, { content: 'I may not read it.' }];
    await a.ask(sessionId, 'read it again');
    expect(sent(3).messages.at(-1)?.content).not.toContain('alpha');
    expect(a.notices()).toEqual([expect.stringMatching(RULES_OFF), expect.stringContaining('rules apply now')]);
    expect(sent(3).messages[0]).toEqual(sent(0).messages[0]);
    expect(sent(3).tools).toEqual(sent(0).tools);
  });

  it('is said again, with the new line, when the fix has a mistake of its own', async () => {
    const { dir, write } = project(BROKEN);
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: dir, mode: 'code' })).sessionId as string;
    write(`${RULES}\nmode = "x\n`);
    fake.script = [{ content: 'Hello.' }];
    await a.ask(sessionId, 'hi');
    expect(a.notices()).toHaveLength(2);
    expect(a.notices()[1]).toMatch(/don't apply .*line 4/);
  });
});

describe('a project settings file with a mistake that is gone at a later message, in a page', () => {
  const GONE = /^This project's settings file is gone/;
  const APPLY_NOW = expect.stringContaining('rules apply now');
  const hello = { content: 'Hello.' };

  it('is said once, and the file is looked for until it is back: then its rules apply', async () => {
    const { dir, write, remove } = project(BROKEN);
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: dir, mode: 'code' })).sessionId as string;
    remove();
    fake.script = [hello, hello, readsFile, { content: 'I may not read it.' }];
    await a.ask(sessionId, 'hi');
    const gone = [expect.stringMatching(RULES_OFF), expect.stringMatching(GONE)];
    expect(a.notices()).toEqual(gone);
    await a.ask(sessionId, 'hi again');
    expect(a.notices()).toEqual(gone);
    write(RULES);
    await a.ask(sessionId, 'read a.txt');
    expect(sent(3).messages.at(-1)?.content).not.toContain('alpha');
    expect(a.notices()).toEqual([...gone, APPLY_NOW]);
    expect(sent(3).messages[0]).toEqual(sent(0).messages[0]);
    expect(JSON.stringify(sent(3))).not.toMatch(/settings file is gone|rules apply now/);
  });

  it('leaves the conversation the rules it has from it, and says so', async () => {
    const { dir, write, remove } = project(`${RULES}ASK = ["write_file"]\n`);
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: dir, mode: 'code' })).sessionId as string;
    remove();
    fake.script = [readsFile, hello, hello];
    await a.ask(sessionId, 'read a.txt');
    expect(sent(1).messages.at(-1)?.content).not.toContain('alpha');
    expect(a.notices().at(-1)).toMatch(/file is gone\. What this conversation already has from it still applies/);
    write('[permissions]\nask = ["write_file"]\n');
    await a.ask(sessionId, 'hi');
    expect(a.notices().at(-1)).toEqual(APPLY_NOW);
    await a.result('command.invoke', { sessionId, line: '/permissions' });
    const said = JSON.stringify(a.events().slice(-6));
    expect(said).toContain('- ask: `write_file`');
    expect(said).toContain('- deny: `read_file(a.txt)`');
  });

  it('is said when it comes back with a mistake, the same one too', async () => {
    const { dir, write, remove } = project(BROKEN);
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: dir, mode: 'code' })).sessionId as string;
    fake.script = [hello, hello];
    remove();
    await a.ask(sessionId, 'hi');
    write(BROKEN);
    await a.ask(sessionId, 'hi again');
    const off = expect.stringMatching(RULES_OFF);
    expect(a.notices()).toEqual([off, expect.stringMatching(GONE), off]);
  });

  it.each([['before'], ['after']])(
    'is looked for in the mode the conversation goes on in, gone %s a message',
    async (when) => {
      const { dir, write, remove } = project(BROKEN);
      const a = client();
      const sessionId = (await a.result('session.open', { cwd: dir, mode: 'code' })).sessionId as string;
      remove();
      fake.script = [hello];
      if (when === 'after') await a.ask(sessionId, 'hi');
      await a.result('command.invoke', { sessionId, line: '/work' });
      fake.script = [hello, readsFile, hello];
      await a.ask(sessionId, 'hi');
      expect(a.notices().filter((text) => GONE.test(text))).toHaveLength(1);
      write(RULES);
      await a.ask(sessionId, 'read a.txt');
      expect(fake.requests.at(-1)?.messages.at(-1)?.content).not.toContain('alpha');
      expect(a.notices().at(-1)).toEqual(APPLY_NOW);
    },
  );

  it('leaves the rules in the mode the conversation goes on in too', async () => {
    const { dir, remove } = project(`${RULES}ASK = ["write_file"]\n`);
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: dir, mode: 'code' })).sessionId as string;
    remove();
    await a.result('command.invoke', { sessionId, line: '/work' });
    fake.script = [readsFile, hello];
    await a.ask(sessionId, 'read a.txt');
    expect(fake.requests.at(-1)?.messages.at(-1)?.content).not.toContain('alpha');
    expect(a.notices().at(-1)).toMatch(/file is gone\. What this conversation already has from it still applies/);
  });

  it('is not looked for once /trust has read the good file', async () => {
    const { dir, write, remove } = project(BROKEN);
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: dir, mode: 'code' })).sessionId as string;
    remove();
    fake.script = [hello, hello];
    await a.ask(sessionId, 'hi');
    write(RULES);
    await a.result('command.invoke', { sessionId, line: '/trust' });
    await a.ask(sessionId, 'hi again');
    expect(a.notices().at(-1)).toMatch(/^Trusted /);
  });
});

describe('the first message after the project settings file is fixed, in a page', () => {
  const HOOK = '[[hooks]]\nevent = "UserPromptSubmit"\ncommand = "echo fake-hook"\n';

  it('attaches nothing the rules deny, in the turn that says they apply', async () => {
    const { dir, write } = project(BROKEN);
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: dir, mode: 'code' })).sessionId as string;
    write(RULES);
    fake.script = [{ content: 'I may not read it.' }];
    await a.ask(sessionId, 'what is in @a.txt?');
    expect(JSON.stringify(sent(0))).toContain('@a.txt');
    expect(JSON.stringify(sent(0))).not.toContain('alpha');
    expect(a.notices()).toEqual([
      expect.stringMatching(RULES_OFF),
      expect.stringMatching(/^Not attached: a\.txt \(a deny rule/),
      expect.stringContaining('rules apply now'),
    ]);
  });

  it('is under them and the hooks you trusted when it is /retry', async () => {
    const { dir, write } = project(RULES + HOOK);
    trustProject(dir);
    write(BROKEN);
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: dir, mode: 'code' })).sessionId as string;
    fake.script = [{ content: 'It says alpha.' }, { content: 'I may not read it.' }];
    await a.ask(sessionId, 'what is in @a.txt?');
    expect(JSON.stringify(sent(0))).toContain('alpha');
    expect(JSON.stringify(sent(0))).not.toContain('fake-hook');

    write(RULES + HOOK);
    await a.retry(sessionId);
    expect(JSON.stringify(sent(1))).toContain('@a.txt');
    expect(JSON.stringify(sent(1))).not.toContain('alpha');
    expect(JSON.stringify(sent(1))).toContain('fake-hook');
    expect(a.notices()).toEqual([
      'Retrying.',
      expect.stringMatching(/^Not attached: a\.txt \(a deny rule/),
      expect.stringContaining('rules apply now'),
    ]);
  });

  it('says a new mistake once when it is /retry, which draws the conversation again', async () => {
    const { dir, write } = project(BROKEN);
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: dir, mode: 'code' })).sessionId as string;
    fake.script = [{ content: 'Hello.' }, { content: 'Hello again.' }];
    await a.ask(sessionId, 'hi');
    write('[permissions]\nDENY = ["read_file(a.txt)"]\n');
    await a.retry(sessionId);
    expect(a.notices()).toEqual([expect.stringContaining('permissions.DENY is not a setting (line 2)'), 'Retrying.']);
  });
});

describe('a project settings file with a mistake in its rules, in a page', () => {
  it.each([
    ['[permissions]\nDENY = ["read_file(a.txt)"]\n', 'permissions.DENY is not a setting (line 2)'],
    ['[permission]\ndeny = ["read_file(a.txt)"]\n', 'permission is not a setting (line 1)'],
  ])('is said as the conversation opens, and the model is told nothing: %j', async (settings, what) => {
    const a = client();
    const opened = await a.result('session.open', { cwd: project(settings).dir, mode: 'code' });
    expect(a.notices()).toEqual([expect.stringContaining(what)]);
    expect(a.notices()[0]).not.toContain('a.txt');
    expect(a.events().find((f) => f.event?.type === 'notice')?.event).not.toHaveProperty('tone');
    fake.script = [{ content: 'Hello.' }];
    await a.ask(opened.sessionId as string, 'hi');
    expect(JSON.stringify(sent(0))).not.toMatch(/not a setting|don't apply/);
  });

  it('says nothing of one text, which is taken as the rule it is', async () => {
    const a = client();
    const { dir } = project('[permissions]\ndeny = "read_file(a.txt)"\n');
    const sessionId = (await a.result('session.open', { cwd: dir, mode: 'code' })).sessionId as string;
    fake.script = [readsFile, { content: 'I may not read it.' }];
    await a.ask(sessionId, 'read a.txt');
    expect(a.notices()).toEqual([]);
    expect(sent(1).messages.at(-1)?.content).not.toContain('alpha');
  });

  it('adds the fixed rule at the next message, and an edit takes no rule away from the conversation', async () => {
    const { dir, write } = project('[permissions]\ndeny = ["read_file(a.txt)"]\nASK = ["write_file"]\n');
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: dir, mode: 'code' })).sessionId as string;
    write('[permissions]\ndeny = ["read_file(b.txt)"]\n');
    writeFileSync(join(dir, 'b.txt'), 'beta\n');
    const readsB = { tool_calls: [{ function: { name: 'read_file', arguments: { path: 'b.txt' } } }] };
    fake.script = [readsFile, readsB, { content: 'I may read neither.' }];
    await a.ask(sessionId, 'read both');
    const results = sent(2)
      .messages.filter((m) => m.role === 'tool')
      .map((m) => m.content);
    expect(results).toHaveLength(2);
    expect(results.join()).not.toMatch(/alpha|beta/);
    expect(a.notices()).toEqual([
      expect.stringContaining('permissions.ASK'),
      expect.stringContaining('rules apply now'),
    ]);
    expect(sent(2).tools).toEqual(sent(0).tools);
  });

  it('says /trust turned the file on, and still which rule has the mistake', async () => {
    const a = client();
    const { dir } = project('[permissions]\nDENY = ["read_file(a.txt)"]\n');
    const sessionId = (await a.result('session.open', { cwd: dir, mode: 'code' })).sessionId as string;
    await a.result('command.invoke', { sessionId, line: '/trust' });
    expect(a.notices().at(-1)).toMatch(/^Trusted .*permissions\.DENY is not a setting \(line 2\)/);
  });
});

describe('a project settings file with a mistake in its hooks or checks, in a page', () => {
  const HOOK = '[[hooks]]\nevent = "UserPromptSubmit"\ncommand = "echo fake-hook"\n';

  it('is said as the conversation opens, and the fix says that /trust turns it on', async () => {
    const { dir, write } = project(`${HOOK}timeout = "fake-time"\n`);
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: dir, mode: 'code' })).sessionId as string;
    expect(a.notices()).toEqual([
      expect.stringContaining('hooks[0].timeout (line 4) should be a number of seconds'),
      expect.stringMatching(/^\.quail\/settings\.toml has hooks, checks or allow rules\. They stay off/),
    ]);
    expect(a.notices()[0]).not.toContain('fake-');
    write(HOOK);
    fake.script = [{ content: 'Hello.' }];
    await a.ask(sessionId, 'hi');
    expect(a.notices().slice(2)).toEqual([
      "quail has read this project's settings again: its deny and ask rules apply now. Changes to its hooks, checks and allow rules take effect with /trust.",
    ]);
    expect(JSON.stringify(sent(0))).not.toMatch(/fake-hook|hooks\[0\]|\/trust/);
  });

  it('keeps the hook a conversation has while the file is being fixed', async () => {
    const { dir, write } = project(`${HOOK}\n[checks]\nverfy = "fake-check"\n`);
    trustProject(dir);
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: dir, mode: 'code' })).sessionId as string;
    write('[checks]\nverify = "fake-check"\n');
    fake.script = [{ content: 'Hello.' }];
    await a.ask(sessionId, 'hi');
    expect(JSON.stringify(sent(0))).toContain('fake-hook');
    expect(a.notices().at(-1)).toMatch(/apply now\. Changes to its hooks, checks .* with \/trust\.$/);
  });
});

describe('a mistake in the rules of your own config.toml, in a page', () => {
  it('is said beside the project’s, and not repeated by a switch of mode', async () => {
    await hub.closeAll();
    const { skipped } = parseConfigText('colour = 1\n[permissions]\nDENY = ["read_file(a.txt)"]\n');
    hub = newHub(undefined, [...skipped, { path: 'colour', message: 'unknown setting' }]);
    const a = client();
    const sessionId = (await a.result('session.open', { cwd: project(BROKEN).dir, mode: 'code' })).sessionId as string;
    const own = expect.stringMatching(/config\.toml, permissions\.DENY is not a setting \(line 3\).* restart quail\.$/);
    expect(a.notices()).toEqual([own, expect.stringMatching(RULES_OFF)]);
    expect(a.notices().join()).not.toContain('colour');
    await a.result('command.invoke', { sessionId, line: '/work' });
    expect(a.notices().filter((text) => /config\.toml|can't read/.test(text))).toHaveLength(2);
  });

  it.each([
    ['[[hooks]]\nevent = "preToolUse"\ncommand = "fake"\n', 'hooks[0].event must be one of PreToolUse, .*, Stop.'],
    ['[[hooks]]\nevent = "PreToolUse"\ncommand = "fake"\nmatch = "Edit"\n', 'hooks[0].match (line 4) names a tool .*?'],
    ['[hooks]\nevent = "Stop"\ncommand = "fake"\n', 'hooks should be .*.'],
    ['[[hook]]\nevent = "Stop"\ncommand = "fake"\n', 'hook unknown setting — did you mean `hooks`?'],
    ['[checks]\nverfy = "fake"\n', 'checks.verfy unknown setting — did you mean `checks.verify`?'],
    ['verify = "fake"\n', 'verify unknown setting.'],
    ['[permissions]\nafterEdit = "fake"\n', 'permissions.afterEdit unknown setting.'],
  ])('is said too of a hook or a check that doesn’t work: %j', async (text, what) => {
    await hub.closeAll();
    writeFileSync(join(process.env.QUAIL_CONFIG_DIR as string, 'config.toml'), `colour = 1\n${text}`);
    hub = newHub(undefined, loadConfig().configIssues);
    const a = client();
    await a.result('session.open', { cwd: project(RULES).dir, mode: 'code' });
    expect(a.notices()).toHaveLength(1);
    const [start, end] = what.split('.*');
    expect(a.notices()[0]).toContain(`config.toml, ${start.replace('(line 4)', '(line 5)')}`);
    expect(a.notices()[0]).toMatch(/ Fix it, then restart quail\.$/);
    expect(a.notices()[0]).toContain(`${end ?? ''} Fix it`);
    expect(a.notices()[0]).not.toMatch(/colour|fake/);
  });
});
