import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, Session } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { resumeSession, switchMode } from '../src/interaction/lifecycle';
import { type CommandHost, runCommand } from '../src/interaction/slash';
import { MOCKUP_GUIDE, toolsFor } from '../src/modes';
import { fixMockupArgs, MOCKUP_TOOL, NOT_DRAWN } from '../src/tools/mockup';
import { FakeOllama, type FakeRequest } from './fake-ollama';

const temp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));
const sig = () => new AbortController().signal;
const yes = { signal: sig(), approve: async () => 'yes' as const };

describe('mockup', () => {
  const fake = new FakeOllama();
  beforeAll(() => fake.start());
  afterAll(() => fake.close());
  let project: string;
  beforeEach(() => {
    fake.reset();
    vi.stubEnv('QUAIL_CONFIG_DIR', temp('quail-mockup-config-'));
    const data = temp('quail-mockup-data-');
    vi.stubEnv('QUAIL_DATA_DIR', data);
    vi.stubEnv('QUAIL_DB', join(data, 't.db'));
    project = temp('quail-mockup-proj-');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const config = (): Config => ({
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    escalateAfter: 0,
    checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false },
    models: { ...DEFAULTS.models, code: 'small', chat: 'small', ask: 'small', fast: 'small', agent: 'small' },
  });

  async function session(mode: 'chat' | 'code' | 'ask' | 'work' = 'chat') {
    const { createSession } = await import('../src/modes');
    return createSession({ config: config(), mode, cwd: project, model: 'small' });
  }

  const call = (args: Record<string, unknown>) => ({
    tool_calls: [{ function: { name: MOCKUP_TOOL, arguments: args } }],
  });

  async function collect(gen: AsyncGenerator<AgentEvent>) {
    const evs: AgentEvent[] = [];
    for await (const e of gen) evs.push(e);
    return evs;
  }

  /** Runs one turn in which the model makes these mockup calls, then answers; returns each call's result message. */
  async function turn(s: Session, ...calls: Record<string, unknown>[]) {
    fake.script = [...calls.map(call), { content: 'done' }];
    const before = fake.requests.length;
    await collect(s.run('make me a mockup', yes));
    const last = fake.requests.at(-1)!;
    const results = last.messages.filter((m) => m.role === 'tool' && m.tool_name === MOCKUP_TOOL);
    expect(fake.requests.length - before).toBe(calls.length + 1);
    return results.slice(-calls.length).map((m) => m.content);
  }

  /** The user message of a request, with its <context> block. */
  const userText = (r: FakeRequest) => r.messages.filter((m) => m.role === 'user').at(-1)!.content;

  const page = (label: string) => `<button>${label}</button>`;

  it('show stores version A and answers "login form A, 1 of 1" with NOT_DRAWN, not as an error', async () => {
    const s = await session();
    const [out] = await turn(s, { action: 'show', name: 'login form', html: page('Sign in') });
    expect(out).toContain('Showed login form A, 1 of 1, at desktop width (1280 px).');
    expect(out).toContain(NOT_DRAWN);
    expect(NOT_DRAWN).toBe(
      'It is saved but not drawn: no Mockups pane is open. Open this conversation in the Quail app or quail web to see it.',
    );
    expect(out).not.toMatch(/^Error/);
    expect(s.mockups?.html('login form', 'A')?.html).toBe(page('Sign in'));
  });

  it('lets the model look again after each change, and stops it when nothing changed', async () => {
    const REPEATED = /You already made this exact call/;
    const refused = (outs: string[]) => outs.flatMap((out, i) => (REPEATED.test(out) ? [i] : []));
    const show = (label: string) => ({ action: 'show', name: 'login form', version: 'A', html: page(label) });
    const look = { action: 'look', name: 'login form', version: 'A' };
    const changes = ['Sign in', 'Log in', 'Enter', 'Go'].flatMap((label) => [show(label), look]);
    expect(refused(await turn(await session(), ...changes))).toEqual([]);
    expect(refused(await turn(await session(), show('Sign in'), look, look, look))).toEqual([3]);
    const same = Array.from({ length: 3 }, () => [show('Sign in'), look]).flat();
    expect(refused(await turn(await session(), ...same))).toEqual([4]);
  });

  it('three shows make A, B and C; a fourth without version is an error naming A, B and C', async () => {
    const s = await session();
    const outs = await turn(
      s,
      { action: 'show', name: 'login form', html: page('1') },
      { action: 'show', name: 'login form', html: page('2'), width: 'phone' },
      { action: 'show', name: 'login form', html: page('3') },
      { action: 'show', name: 'login form', html: page('4') },
    );
    expect(outs[1]).toContain('Showed login form B, 2 of 2, at phone width (390 px).');
    expect(outs[2]).toContain('login form C, 3 of 3');
    expect(outs[3]).toContain('login form already has A, B and C. Give version to replace one, or remove one first.');
    expect(s.mockups?.store.sets[0].versions.map((v) => v.html)).toEqual([page('1'), page('2'), page('3')]);
  });

  it("list names the sets, their letters and widths, and the owner's pick", async () => {
    const s = await session();
    const [empty] = await turn(s, { action: 'list' });
    expect(empty).toContain('No mockups yet.');
    await turn(
      s,
      { action: 'show', name: 'login form', html: page('1') },
      { action: 'show', name: 'login form', html: page('2'), width: 'tablet' },
    );
    s.mockups!.ownerPicked('login form', 'B');
    const [out] = await turn(s, { action: 'list' });
    expect(out).toContain('- login form: A (desktop), B (tablet); picked by the user: B');
  });

  it("look on a missing letter names the set's letters", async () => {
    const s = await session();
    await turn(s, { action: 'show', name: 'login form', html: page('1') });
    const [missing, found] = await turn(
      s,
      { action: 'look', name: 'login form', version: 'C' },
      { action: 'look', name: 'login form', version: 'a' },
    );
    expect(missing).toContain('login form has A, not C.');
    expect(found).toContain('login form A');
    expect(found).toContain(NOT_DRAWN);
  });

  it('remove takes a version, then the whole set', async () => {
    const s = await session();
    await turn(
      s,
      { action: 'show', name: 'login form', html: page('1') },
      { action: 'show', name: 'login form', html: page('2') },
      { action: 'show', name: 'login form', html: page('3') },
    );
    const [one, all] = await turn(
      s,
      { action: 'remove', name: 'login form', version: 'B' },
      { action: 'remove', name: 'login form' },
    );
    expect(one).toContain('Removed login form B.');
    expect(all).toContain('Removed login form (2 versions).');
    expect(s.mockups?.store.sets).toEqual([]);
  });

  it('a bad version or width is refused in words', async () => {
    const s = await session();
    const [d, w] = await turn(
      s,
      { action: 'show', name: 'x', html: page('1'), version: 'D' },
      { action: 'show', name: 'x', html: page('1'), width: 'watch' },
    );
    const [proto] = await turn(s, { action: 'show', name: 'x', html: page('1'), width: 'toString' });
    expect(proto).toContain('Widths are phone, tablet or desktop.');
    expect(d).toContain('Versions are A, B or C.');
    expect(w).toContain('Widths are phone, tablet or desktop.');
    expect(s.mockups?.store.sets).toEqual([]);
  });

  it('fixArgs: version "b" → B, "version c" → C, width "mobile" → phone, "iPad" → tablet', () => {
    expect(fixMockupArgs({ action: 'show', version: 'b' }).version).toBe('B');
    expect(fixMockupArgs({ action: 'show', version: ' version c ' }).version).toBe('C');
    expect(fixMockupArgs({ action: 'show', width: 'mobile' }).width).toBe('phone');
    expect(fixMockupArgs({ action: 'show', width: 'iPhone' }).width).toBe('phone');
    expect(fixMockupArgs({ action: 'show', width: 'iPad' }).width).toBe('tablet');
    expect(fixMockupArgs({ action: 'show', width: 'Laptop' }).width).toBe('desktop');
    expect(fixMockupArgs({ action: 'show', width: 'Phone' }).width).toBe('phone');
  });

  it('fixArgs unwraps a whole page fenced in ```html … ```', () => {
    const html = '\n```html\n<!doctype html>\n<p>hi</p>\n```\n';
    expect(fixMockupArgs({ action: 'show', html }).html).toBe('<!doctype html>\n<p>hi</p>');
    expect(fixMockupArgs({ action: 'show', html: '```\n<p>x</p>\n```' }).html).toBe('<p>x</p>');
  });

  it('fixArgs keeps a fence inside the page (<pre>```js</pre>)', () => {
    const html = '<html>\n<pre>```js\nlet a = 1;\n```</pre>\n</html>';
    expect(fixMockupArgs({ action: 'show', html }).html).toBe(html);
  });

  it('fixArgs turns \\" into " only when the page has no bare quote', () => {
    expect(fixMockupArgs({ action: 'show', html: '<a href=\\"#\\">x</a>' }).html).toBe('<a href="#">x</a>');
    const mixed = '<a title="x \\" y">z</a>';
    expect(fixMockupArgs({ action: 'show', html: mixed }).html).toBe(mixed);
  });

  it('fixArgs turns a literal \\n into newlines only when the page has none and its quotes are escaped too', () => {
    expect(fixMockupArgs({ action: 'show', html: '<div class=\\"a\\">\\n\\t<p>x</p>\\n</div>' }).html).toBe(
      '<div class="a">\n\t<p>x</p>\n</div>',
    );
    // A one-line page whose script means \n keeps it.
    const script = "<p>x</p><script>const s = 'a\\nb';</script>";
    expect(fixMockupArgs({ action: 'show', html: script }).html).toBe(script);
    const quoted = '<p class="a">x</p><script>const s = \'a\\nb\';</script>';
    expect(fixMockupArgs({ action: 'show', html: quoted }).html).toBe(quoted);
    const real = '<div>\n<pre>a\\nb</pre>\n</div>';
    expect(fixMockupArgs({ action: 'show', html: real }).html).toBe(real);
    // All three slips at once, as a local model sends them.
    expect(fixMockupArgs({ action: 'show', html: '```html\\n<a href=\\"#\\">x</a>\\n```' }).html).toBe(
      '<a href="#">x</a>',
    );
  });

  it('fixArgs leaves other arguments alone', () => {
    expect(fixMockupArgs({ action: 'list' })).toEqual({ action: 'list' });
  });

  it('the store is saved with the session and comes back on resume', async () => {
    const s = await session();
    await turn(
      s,
      { action: 'show', name: 'login form', html: page('1') },
      { action: 'show', name: 'login form', html: page('2'), width: 'phone' },
    );
    s.mockups!.ownerPicked('login form', 'B');
    s.save();
    const store = await import('../src/store/db');
    const row = store.loadSession(s.id)!;
    expect(row.mockups).toBeTruthy();
    const next = resumeSession(s, row);
    expect(next.mockups).not.toBe(s.mockups);
    expect(next.mockups?.store).toEqual(s.mockups?.store);
  });

  it('a damaged saved store is dropped with a notice, never trusted; the next save clears it', async () => {
    const s = await session();
    await turn(s, { action: 'show', name: 'login form', html: page('1') });
    s.save();
    const store = await import('../src/store/db');
    const row = store.loadSession(s.id)!;
    const next = resumeSession(s, { ...row, mockups: '{"sets":[{"name":"x","versions":[{"letter":"D"}]}]}' });
    expect(next.mockups?.store.sets).toEqual([]);
    fake.script = [{ content: 'ok' }];
    const events = await collect(next.run('hello', yes));
    expect(events.some((e) => e.type === 'notice' && /saved mockups/.test(e.text))).toBe(true);
    expect(userText(fake.requests.at(-1)!)).toMatch(/Mockups: The saved mockups/);
    next.save();
    expect(store.loadSession(s.id)!.mockups).toBeNull();
  });

  it('/chat → /code keeps the mockups (switchMode hands the same Mockups over)', async () => {
    const s = await session('chat');
    await turn(s, { action: 'show', name: 'login form', html: page('1') });
    let current: Session = s;
    const host = { ...commandHost(() => current), replaceSession: (n: Session) => (current = n) };
    expect(await runCommand(host, '/code')).toBe('ran');
    expect(current.mode).toBe('code');
    expect(current.mockups).toBe(s.mockups);
    expect(switchMode(current, 'chat').mockups).toBe(s.mockups);
  });

  it("a subagent shares the parent's mockups", async () => {
    const s = await session('code');
    // makeAgent is private: the task tool is its only caller, and a real subagent run needs a whole scripted turn.
    const make = (s as unknown as { makeAgent: (p: Session, n: string) => Session | undefined }).makeAgent;
    const child = make(s, 'explore');
    expect(child).toBeDefined();
    expect(child!.mockups).toBe(s.mockups);
  });

  it("<context> names the open version, and the owner's pick and point once", async () => {
    const s = await session();
    await turn(
      s,
      { action: 'show', name: 'login form', html: page('Sign in') },
      { action: 'show', name: 'login form', html: page('Go') },
    );
    s.mockups!.ownerPicked('login form', 'B');
    s.mockups!.ownerPointed({ set: 'login form', letter: 'B', tag: 'button', text: 'Sign in', path: 'form > button' });
    fake.script = [{ content: 'ok' }];
    await collect(s.run('what did I pick?', yes));
    const first = userText(fake.requests.at(-1)!);
    expect(first).toMatch(/<context>[\s\S]*Current mockup: login form B[\s\S]*<\/context>/);
    expect(first).toContain('The user picked login form B');
    expect(first).toContain(
      'In login form B the user pointed at: button "Sign in" at "form > button", as the mockup page reports it',
    );
    fake.script = [{ content: 'ok' }];
    await collect(s.run('and now?', yes));
    const second = userText(fake.requests.at(-1)!);
    expect(second).toContain('Current mockup: login form B');
    // Whether a pane shows it only the page knows: the owner may have put the pane away, or have none open.
    expect(second).not.toContain('Mockups pane');
    expect(second).not.toContain('The user picked');
    expect(second).not.toContain('pointed at');
  });

  it('code mode carries the mockup lines in its <context> block', async () => {
    const s = await session('code');
    s.mockups!.show({ name: 'toggle row', html: page('On'), now: 1 });
    s.mockups!.ownerPicked('toggle row', 'A');
    fake.script = [{ content: 'ok' }];
    await collect(s.run('hi', yes));
    const text = userText(fake.requests.at(-1)!);
    expect(text).toMatch(/<context>\nCurrent mockup: toggle row A\nThe user picked toggle row A\n<\/context>/);
  });

  it('a session without mockups gets no mockup lines', async () => {
    const s = await session();
    fake.script = [{ content: 'ok' }];
    await collect(s.run('hi', yes));
    expect(userText(fake.requests.at(-1)!)).not.toMatch(/Mockup/);
  });

  it('the system prompt has MOCKUP_GUIDE only when the session has the tool, and is byte-identical across turns, in chat and in code', async () => {
    for (const mode of ['chat', 'code'] as const) {
      const s = await session(mode);
      expect(s.system().content).toContain(MOCKUP_GUIDE);
      const before = fake.requests.length;
      await turn(s, { action: 'show', name: 'login form', html: page('1') });
      s.mockups!.ownerPicked('login form', 'A');
      fake.script = [{ content: 'ok' }];
      await collect(s.run('again', yes));
      const requests = fake.requests.slice(before);
      expect(new Set(requests.map((r) => r.messages[0].content)).size).toBe(1);
      expect(new Set(requests.map((r) => JSON.stringify(r.tools))).size).toBe(1);
    }
    for (const mode of ['ask', 'work'] as const) {
      const s = await session(mode);
      expect(s.system().content).not.toContain(MOCKUP_GUIDE);
      expect(s.tools.map((t) => t.name)).not.toContain(MOCKUP_TOOL);
    }
  });

  it('mockup is a core tool in chat and in code, absent in ask and work', () => {
    const c = config();
    for (const mode of ['chat', 'code'] as const) {
      const tool = toolsFor(mode, c).find((t) => t.name === MOCKUP_TOOL);
      expect(tool).toBeDefined();
      expect(tool?.tier).not.toBe('extra');
    }
    for (const mode of ['ask', 'work'] as const)
      expect(toolsFor(mode, c).map((t) => t.name)).not.toContain(MOCKUP_TOOL);
  });

  it('/mockup lists the sets; /mockup clear removes them all', async () => {
    const s = await session();
    const said: string[] = [];
    const notices: string[] = [];
    const host = {
      ...commandHost(() => s),
      say: (md: string) => said.push(md),
      notice: (text: string) => notices.push(text),
    };
    expect(await runCommand(host, '/mockup')).toBe('ran');
    expect(said.at(-1)).toBe('No mockups yet.');
    s.mockups!.show({ name: 'login form', html: page('1'), now: 1 });
    s.mockups!.show({ name: 'toggle', html: page('2'), now: 1 });
    expect(await runCommand(host, '/mockup')).toBe('ran');
    expect(said.at(-1)).toContain('- login form: A (desktop)');
    // No showViewer: a page of quail web or the app, which already shows them.
    expect(said.at(-1)).toContain('They are in this conversation’s Mockups pane.');
    expect(said.at(-1)).toContain('“Show the mockups”');
    expect(said.at(-1)).not.toMatch(/Quail app|quail web/);
    const terminal = { ...host, showViewer: async () => ({ kind: 'opened' as const }) };
    expect(await runCommand(terminal as unknown as typeof host, '/mockup')).toBe('ran');
    expect(said.at(-1)).toContain('The mockups opened in your browser.');
    expect(await runCommand(host, '/mockup clear')).toBe('ran');
    expect(said.at(-1)).toBe('Removed 2 sets of mockups.');
    expect(s.mockups!.store.sets).toEqual([]);
    expect(await runCommand(host, '/mockup clear')).toBe('ran');
    expect(said.at(-1)).toBe('There were no mockups to remove.');
    expect(await runCommand(host, '/mockup frobnicate')).toBe('ran');
    expect(notices.at(-1)).toMatch(/\/mockup clear/);
  });

  it('a session that never used mockup saves no store (column stays NULL)', async () => {
    const s = await session();
    fake.script = [{ content: 'ok' }];
    await collect(s.run('hello', yes));
    s.save();
    const store = await import('../src/store/db');
    expect(store.loadSession(s.id)!.mockups).toBeNull();
  });
});

function commandHost(session: () => Session): CommandHost {
  const none = () => {};
  return {
    session,
    busy: () => false,
    commands: () => [],
    say: none,
    notice: none,
    pick: async () => undefined,
    confirm: async () => undefined,
    open: none,
    replaceSession: none,
    clearConversation: async () => {},
    resetTranscript: async () => {},
    refresh: none,
    submit: async () => {},
    setAuto: none,
    setPlanMode: none,
    copy: () => true,
    save: none,
    diff: none,
    working: async (_phase, run) => run(new AbortController().signal),
    leave: async () => {},
  };
}
