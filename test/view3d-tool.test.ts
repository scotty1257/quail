import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, Session } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { resumeSession, switchMode } from '../src/interaction/lifecycle';
import { type CommandHost, runCommand } from '../src/interaction/slash';
import { VIEW3D_GUIDE } from '../src/modes';
import { VIEW3D_TOOL } from '../src/tools/view3d';
import { FakeOllama, type FakeRequest } from './fake-ollama';

const temp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));
const fixture = (name: string) => join(__dirname, 'fixtures', 'model3d', name);
const sig = () => new AbortController().signal;
const yes = { signal: sig(), approve: async () => 'yes' as const };

/** An ASCII STL of a tetrahedron: four faces, so a scene saved on a cube's f5 and f6 finds them gone. */
function tetrahedron(): string {
  const p = [
    [0, 0, 0],
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ];
  const faces = [
    [0, 2, 1],
    [0, 1, 3],
    [0, 3, 2],
    [1, 2, 3],
  ];
  const facet = (f: number[]) =>
    `facet normal 0 0 0\nouter loop\n${f.map((i) => `vertex ${p[i].join(' ')}`).join('\n')}\nendloop\nendfacet`;
  return `solid tet\n${faces.map(facet).join('\n')}\nendsolid tet\n`;
}

describe('view3d', () => {
  const fake = new FakeOllama();
  beforeAll(() => fake.start());
  afterAll(() => fake.close());
  let project: string;
  beforeEach(() => {
    fake.reset();
    vi.stubEnv('QUAIL_CONFIG_DIR', temp('quail-view3d-config-'));
    const data = temp('quail-view3d-data-');
    vi.stubEnv('QUAIL_DATA_DIR', data);
    vi.stubEnv('QUAIL_DB', join(data, 't.db'));
    project = temp('quail-view3d-proj-');
    copyFileSync(fixture('cube.stl'), join(project, 'cube.stl'));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const config = (): Config => ({
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    // Several refusals in one turn are the point of some tests here, not a reason to hand the turn to a heavier model.
    escalateAfter: 0,
    checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false },
    models: { ...DEFAULTS.models, code: 'small', chat: 'small', ask: 'small', fast: 'small', agent: 'small' },
  });

  async function session(mode: 'chat' | 'code' | 'ask' = 'chat', rules?: { deny?: string[] }) {
    const { createSession } = await import('../src/modes');
    return createSession({ config: config(), mode, cwd: project, model: 'small', rules });
  }

  const call = (args: Record<string, unknown>) => ({
    tool_calls: [{ function: { name: VIEW3D_TOOL, arguments: args } }],
  });

  async function collect(gen: AsyncGenerator<AgentEvent>) {
    const evs: AgentEvent[] = [];
    for await (const e of gen) evs.push(e);
    return evs;
  }

  /** Runs one turn in which the model makes these view3d calls, then answers; returns each call's result text. */
  async function turn(s: Session, ...calls: Record<string, unknown>[]): Promise<string[]> {
    fake.script = [...calls.map(call), { content: 'done' }];
    const before = fake.requests.length;
    await collect(s.run('look at the part', yes));
    const last = fake.requests.at(-1)!;
    const results = last.messages.filter((m) => m.role === 'tool' && m.tool_name === VIEW3D_TOOL);
    expect(fake.requests.length - before).toBe(calls.length + 1);
    return results.slice(-calls.length).map((m) => m.content);
  }

  /** The user message of a request, with its <context> block. */
  const userText = (r: FakeRequest) => r.messages.filter((m) => m.role === 'user').at(-1)!.content;

  it('open answers with size, counts and largest faces', async () => {
    const s = await session();
    const [out] = await turn(s, { action: 'open', path: 'cube.stl' });
    expect(out).toContain('cube.stl');
    expect(out).toContain('6 faces');
    expect(out).toMatch(/Size 1 × 1 × 1/);
    expect(out).toMatch(/Largest faces: f1/);
    expect(s.viewer3d?.part?.faces.length).toBe(6);
    expect(s.viewer3d?.scene?.file).toMatchObject({ path: join(project, 'cube.stl') });
  });

  it('open on a denied path is refused like read_file', async () => {
    mkdirSync(join(project, 'secret'));
    copyFileSync(fixture('cube.stl'), join(project, 'secret', 'cube.stl'));
    const s = await session('chat', { deny: ['read_file(secret/**)'] });
    const [out] = await turn(s, { action: 'open', path: 'secret/cube.stl' });
    expect(out).toMatch(/deny rule/);
    expect(s.viewer3d?.part).toBeUndefined();
  });

  it('open outside the session folder taints the conversation', async () => {
    const elsewhere = temp('quail-view3d-elsewhere-');
    copyFileSync(fixture('cube.stl'), join(elsewhere, 'part.stl'));
    const s = await session();
    expect(s.egress.taint).toBeUndefined();
    await turn(s, { action: 'open', path: join(elsewhere, 'part.stl') });
    expect(s.egress.taint).toMatch(/part\.stl \(a file outside the project\)/);
  });

  it('a later call on a part opened by hand from outside the folder taints too', async () => {
    const elsewhere = temp('quail-view3d-elsewhere-');
    copyFileSync(fixture('cube.stl'), join(elsewhere, 'part.stl'));
    const s = await session();
    await s.viewer3d!.open(join(elsewhere, 'part.stl'));
    await turn(s, { action: 'info' });
    expect(s.egress.taint).toMatch(/part\.stl \(a file outside the project\)/);
  });

  it("taints a saved call on the open part when quail can't tell which part it was", async () => {
    const { callTaint } = await import('../src/agent/egress');
    const s = await session();
    for (const action of ['snapshot', 'info', 'flag'])
      expect(callTaint(VIEW3D_TOOL, { action }, { cwd: project })).toMatch(/can't check now/);
    // With the viewer known and nothing open, nothing was shown.
    expect(callTaint(VIEW3D_TOOL, { action: 'snapshot' }, { cwd: project, viewer3d: s.viewer3d })).toBeUndefined();
    expect(callTaint(VIEW3D_TOOL, { action: 'open', path: 'cube.stl' }, { cwd: project })).toBeUndefined();
    expect(callTaint(VIEW3D_TOOL, { action: 'open', path: '/etc/hosts.stl' }, { cwd: project })).toMatch(/outside/);
  });

  it('a part inside the session folder leaves the conversation untainted', async () => {
    const s = await session();
    await turn(s, { action: 'open', path: 'cube.stl' }, { action: 'info' }, { action: 'snapshot' });
    expect(s.egress.taint).toBeUndefined();
  });

  it('view preset top then info reports the top view', async () => {
    const s = await session();
    const [, view, info] = await turn(
      s,
      { action: 'open', path: 'cube.stl' },
      { action: 'view', preset: 'top' },
      { action: 'info' },
    );
    expect(view).toMatch(/top view/);
    expect(info).toMatch(/top view/);
    expect(info).toContain('6 faces');
  });

  it('color f1 red, then info f1 says red', async () => {
    const s = await session();
    const [, color, info] = await turn(
      s,
      { action: 'open', path: 'cube.stl' },
      { action: 'color', target: 'f1', color: 'red' },
      { action: 'info', target: 'f1' },
    );
    expect(color).toMatch(/f1/);
    expect(info).toMatch(/^f1: a plane face/);
    expect(info).toMatch(/red/);
  });

  it('an unknown colour lists the names it knows', async () => {
    const s = await session();
    const [, out] = await turn(
      s,
      { action: 'open', path: 'cube.stl' },
      { action: 'color', target: 'f1', color: 'chartreuse' },
    );
    expect(out).toMatch(/chartreuse/);
    expect(out).toMatch(/red, orange/);
    expect(out).toMatch(/#rrggbb/);
  });

  it('select near "512,384" kind face names the face under the middle', async () => {
    const s = await session();
    const [, , out] = await turn(
      s,
      { action: 'open', path: 'cube.stl' },
      { action: 'view', preset: 'front' },
      { action: 'select', near: '512,384', kind: 'face' },
    );
    // f3 is the cube fixture's -Y face, the one the front view looks at.
    expect(out).toMatch(/^Selected f3/);
    expect(out).toMatch(/facing -y/);
    expect(s.viewer3d?.scene?.selection).toEqual(['f3']);
  });

  it('flag adds, changes by id and removes', async () => {
    const s = await session();
    const [, add, change, remove] = await turn(
      s,
      { action: 'open', path: 'cube.stl' },
      { action: 'flag', target: 'f2', text: 'check this hole' },
      { action: 'flag', id: 1, text: 'check this face' },
      { action: 'flag', id: 1, remove: true },
    );
    expect(add).toMatch(/flag 1 on f2/i);
    expect(change).toMatch(/flag 1/i);
    expect(change).toContain('check this face');
    expect(remove).toMatch(/removed flag 1/i);
    expect(s.viewer3d?.scene?.flags).toEqual([]);
    expect(s.viewer3d?.scene?.nextFlagId).toBe(2);
  });

  it('an unknown piece names the valid range and leaves the scene unchanged', async () => {
    const s = await session();
    await turn(s, { action: 'open', path: 'cube.stl' }, { action: 'color', target: 'f2', color: 'blue' });
    const before = structuredClone(s.viewer3d?.scene);
    const outs = await turn(
      s,
      { action: 'color', target: 'f1, f9999', color: 'red' },
      { action: 'select', target: 'face twelve' },
      { action: 'flag', target: '', text: 'x' },
      { action: 'zoom', target: 'e400' },
      { action: 'view', target: 'e1' },
    );
    expect(outs[0]).toMatch(/f1 to f6/);
    expect(outs[1]).toMatch(/f1 to f6/);
    expect(outs[2]).toMatch(/f1 to f6/);
    expect(outs[3]).toMatch(/e1 to e12/);
    expect(outs[4]).toMatch(/f1 to f6/);
    expect(s.viewer3d?.scene).toEqual(before);
  });

  it('fixArgs repairs "F12", "face 12" and a bare 12 for target', async () => {
    const s = await session();
    const tool = s.tools.find((t) => t.name === VIEW3D_TOOL)!;
    const fix = (target: unknown) => (tool.fixArgs!({ action: 'info', target } as never) as { target: unknown }).target;
    expect(fix('F12')).toBe('f12');
    expect(fix('face 12')).toBe('f12');
    expect(fix(12)).toBe('f12');
    expect(fix('Edge 3, VERTEX 2 and f4')).toBe('e3, v2, f4');
    expect(fix('part')).toBe('part');
    expect(fix(undefined)).toBeUndefined();
  });

  it('snapshot with no viewer is an error that says how to open one, with the view in words', async () => {
    const s = await session();
    fake.script = [call({ action: 'open', path: 'cube.stl' }), call({ action: 'snapshot' }), { content: 'ok' }];
    const events = await collect(s.run('show me', yes));
    const end = events.filter((e) => e.type === 'tool_end').at(-1) as Extract<AgentEvent, { type: 'tool_end' }>;
    expect(end.result.isError).toBe(true);
    expect(end.result.output).toMatch(
      /^The 3D viewer is not open\. Open this conversation in the Quail app or quail web, or type \/view3d\./,
    );
    expect(end.result.output).toMatch(/iso view/);
  });

  it('snapshot through a viewer names the visible pieces, and sends the picture only to a model that sees', async () => {
    const s = await session();
    const scenes: unknown[] = [];
    const asked: string[] = [];
    s.viewer3d!.link = {
      sceneChanged: (scene) => scenes.push(scene),
      snapshot: async (numbers) => {
        asked.push(numbers);
        return { png: 'iVBORw0K', visible: [{ name: 'f3', share: 0.42 }], hiddenFlags: [2] };
      },
    };
    fake.capabilities = ['completion', 'tools', 'vision'];
    fake.script = [
      call({ action: 'open', path: 'cube.stl' }),
      call({ action: 'snapshot', numbers: 'vertices' }),
      { content: 'ok' },
    ];
    await collect(s.run('show me', yes));
    const result = fake.requests.at(-1)!.messages.at(-1)!;
    expect(asked).toEqual(['vertices']);
    expect(result.content).toMatch(/Visible, largest first: f3 42%/);
    expect(result.content).toMatch(/Flags on hidden pieces \(drawn dimmed\): 2/);
    expect(result.content).toMatch(/Snapshots show vertex numbers/);
    expect(result.images).toEqual(['iVBORw0K']);
    // The link heard about the part being opened and the numbers changing.
    expect(scenes.length).toBe(2);

    fake.capabilities = ['completion', 'tools'];
    fake.script = [call({ action: 'snapshot' }), { content: 'ok' }];
    await collect(s.run('again', yes));
    expect(fake.requests.at(-1)!.messages.at(-1)!.images).toBeUndefined();
  });

  it('every action but open needs a part', async () => {
    const s = await session();
    const outs = await turn(s, { action: 'info' }, { action: 'view', preset: 'top' }, { action: 'snapshot' });
    for (const out of outs) expect(out).toBe('No part is open. Use action open with a path first.');
  });

  it('the scene is saved with the session and restored on resume', async () => {
    const s = await session();
    await turn(
      s,
      { action: 'open', path: 'cube.stl' },
      { action: 'view', preset: 'top' },
      { action: 'flag', target: 'f2', text: 'top face' },
    );
    s.save();
    const store = await import('../src/store/db');
    const row = store.loadSession(s.id)!;
    expect(row.view3d).toBeTruthy();
    const next = resumeSession(s, row);
    expect(await next.viewer3d!.settled()).toEqual([]);
    expect(next.viewer3d?.scene).toEqual(s.viewer3d?.scene);
    expect(next.viewer3d?.part?.faces.length).toBe(6);
  });

  it('resume with the file changed keeps the view, drops flags on vanished pieces and notes it', async () => {
    const s = await session();
    await turn(
      s,
      { action: 'open', path: 'cube.stl' },
      { action: 'view', preset: 'left' },
      { action: 'flag', target: 'f6', text: 'on the last face' },
      { action: 'flag', target: 'f1', text: 'on the first face' },
    );
    s.save();
    const saved = structuredClone(s.viewer3d!.scene!);
    writeFileSync(join(project, 'cube.stl'), tetrahedron());
    const store = await import('../src/store/db');
    const next = resumeSession(s, store.loadSession(s.id)!);
    const notices = await next.viewer3d!.settled();
    expect(notices.join(' ')).toMatch(/cube\.stl changed/);
    expect(notices.join(' ')).toMatch(/flag 1 on f6/);
    expect(next.viewer3d?.scene?.camera).toEqual(saved.camera);
    expect(next.viewer3d?.scene?.flags.map((f) => f.target)).toEqual(['f1']);
    expect(next.viewer3d?.part?.faces.length).toBe(4);
    // The notice reaches the person at the next turn, and the model in its context.
    fake.script = [{ content: 'ok' }];
    const events = await collect(next.run('hello', yes));
    expect(events.some((e) => e.type === 'notice' && /cube\.stl changed/.test(e.text))).toBe(true);
    expect(userText(fake.requests.at(-1)!)).toMatch(/cube\.stl changed/);
  });

  it('resume with the file missing says so and view3d answers "No part is open…"', async () => {
    const s = await session();
    await turn(s, { action: 'open', path: 'cube.stl' });
    s.save();
    rmSync(join(project, 'cube.stl'));
    const store = await import('../src/store/db');
    const next = resumeSession(s, store.loadSession(s.id)!);
    const notices = await next.viewer3d!.settled();
    expect(notices.join(' ')).toMatch(/cube\.stl/);
    expect(notices.join(' ')).toMatch(/no such file/);
    expect(next.viewer3d?.part).toBeUndefined();
    const [out] = await turn(next, { action: 'info' });
    expect(out).toBe('No part is open. Use action open with a path first.');
  });

  it('a damaged saved scene is dropped with a notice, never trusted', async () => {
    const { createSession } = await import('../src/modes');
    const bad = JSON.stringify({ file: { path: join(project, 'cube.stl') }, camera: 'sideways' });
    const s = createSession({ config: config(), mode: 'chat', cwd: project, model: 'small', id: 'x1', view3d: bad });
    const notices = await s.viewer3d!.settled();
    expect(notices.join(' ')).toMatch(/saved 3D view/);
    expect(s.viewer3d?.scene).toBeUndefined();
  });

  it('/chat → /code keeps the open part', async () => {
    const s = await session('chat');
    await turn(s, { action: 'open', path: 'cube.stl' }, { action: 'view', preset: 'right' });
    let current: Session = s;
    const host = { ...commandHost(() => current), replaceSession: (n: Session) => (current = n) };
    expect(await runCommand(host, '/code')).toBe('ran');
    expect(current.mode).toBe('code');
    expect(current.viewer3d).toBe(s.viewer3d);
    expect(current.viewer3d?.scene?.camera.azimuth).toBe(90);
    expect(switchMode(current, 'chat').viewer3d).toBe(s.viewer3d);
  });

  it("<context> names the open file and the owner's selection once", async () => {
    const s = await session();
    await turn(s, { action: 'open', path: 'cube.stl' });
    s.viewer3d!.ownerSelected(['f2', 'e1']);
    fake.script = [{ content: 'ok' }];
    await collect(s.run('what did I pick?', yes));
    const first = userText(fake.requests.at(-1)!);
    expect(first).toMatch(/<context>[\s\S]*3D part open in view3d: cube\.stl[\s\S]*<\/context>/);
    expect(first).toMatch(/selected f2, e1/);
    fake.script = [{ content: 'ok' }];
    await collect(s.run('and now?', yes));
    const second = userText(fake.requests.at(-1)!);
    expect(second).toContain('3D part open in view3d: cube.stl');
    expect(second).not.toMatch(/selected f2/);
  });

  it('code mode carries the viewer line too', async () => {
    const s = await session('code');
    await s.viewer3d!.open(join(project, 'cube.stl'));
    fake.script = [{ content: 'ok' }];
    await collect(s.run('hi', yes));
    expect(userText(fake.requests.at(-1)!)).toContain('3D part open in view3d: cube.stl');
  });

  it('the system prompt has VIEW3D_GUIDE only when the session has the tool, and is identical across turns', async () => {
    const chat = await session('chat');
    expect(chat.tools.map((t) => t.name)).toContain(VIEW3D_TOOL);
    expect(chat.system().content).toContain(VIEW3D_GUIDE);
    const code = await session('code');
    expect(code.tools.find((t) => t.name === VIEW3D_TOOL)?.tier).toBe('extra');
    expect(code.system().content).toContain(VIEW3D_GUIDE);
    const ask = await session('ask');
    expect(ask.tools.map((t) => t.name)).not.toContain(VIEW3D_TOOL);
    expect(ask.system().content).not.toContain(VIEW3D_GUIDE);

    const before = fake.requests.length;
    await turn(chat, { action: 'open', path: 'cube.stl' }, { action: 'view', preset: 'top' });
    fake.script = [{ content: 'ok' }];
    await collect(chat.run('again', yes));
    const requests = fake.requests.slice(before);
    const systems = new Set(requests.map((r) => r.messages[0].content));
    const tools = new Set(requests.map((r) => JSON.stringify(r.tools)));
    expect(systems.size).toBe(1);
    expect(tools.size).toBe(1);
  });

  it('/view3d <path> opens a part; /view3d alone reports what is open', async () => {
    const s = await session();
    const said: string[] = [];
    const notices: string[] = [];
    const host = {
      ...commandHost(() => s),
      say: (md: string) => said.push(md),
      notice: (text: string) => notices.push(text),
    };
    expect(await runCommand(host, '/view3d')).toBe('ran');
    expect(said.at(-1)).toMatch(/No part is open/);
    expect(await runCommand(host, '/view3d cube.stl')).toBe('ran');
    expect(said.at(-1)).toMatch(/Opened cube\.stl/);
    expect(said.at(-1)).toContain('6 faces');
    expect(s.viewer3d?.part?.faces.length).toBe(6);
    expect(await runCommand(host, '/view3d')).toBe('ran');
    expect(said.at(-1)).toMatch(/cube\.stl/);
    expect(said.at(-1)).toMatch(/iso view/);
    expect(await runCommand(host, '/view3d missing.stl')).toBe('ran');
    expect(notices.at(-1)).toMatch(/missing\.stl: there is no such file/);
    expect(s.viewer3d?.scene?.file.path).toBe(join(project, 'cube.stl'));
  });
});

/** A front end for slash commands that does nothing but hold the session. */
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
    resetTranscript: async () => {},
    refresh: none,
    submit: async () => {},
    setAuto: none,
    setPlanMode: none,
    copy: () => true,
    save: none,
    diff: none,
    working: async (_phase, run) => run(),
    leave: async () => {},
  };
}
