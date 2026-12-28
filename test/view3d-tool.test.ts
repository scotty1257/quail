import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { marked, type Tokens } from 'marked';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, Session } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { resumeSession, switchMode } from '../src/interaction/lifecycle';
import { type CommandHost, runCommand } from '../src/interaction/slash';
import { buildPart } from '../src/model3d/part';
import { readModel } from '../src/model3d/read';
import { newScene, resetView, type Scene } from '../src/model3d/scene';
import { Viewer3d } from '../src/model3d/viewer';
import { VIEW3D_GUIDE } from '../src/modes';
import { fixView3dArgs, VIEW3D_TOOL } from '../src/tools/view3d';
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

  async function session(mode: 'chat' | 'code' | 'ask' = 'chat', rules?: { deny?: string[]; ask?: string[] }) {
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

  describe('the guard against repeated calls', () => {
    const REPEATED = /You already made this exact call/;
    const open = (part: string) => ({ action: 'open', path: part });
    const info = { action: 'info' };
    const snapshot = { action: 'snapshot' };
    const refused = (outs: string[]) => outs.flatMap((out, i) => (REPEATED.test(out) ? [i] : []));
    beforeEach(() => {
      for (const name of ['wedge.stl', 'tip.stl', 'foot.stl']) writeFileSync(join(project, name), tetrahedron());
    });

    it('lets the model open one part after another and look at each', async () => {
      const s = await session();
      const parts = ['cube.stl', 'wedge.stl', 'tip.stl', 'foot.stl'];
      expect(refused(await turn(s, ...parts.flatMap((p) => [open(p), info, snapshot])))).toEqual([]);
    });

    it('lets it look again after each change to the view', async () => {
      const s = await session();
      const views = ['front', 'right', 'top', 'back'].map((preset) => ({ action: 'view', preset }));
      expect(refused(await turn(s, open('cube.stl'), ...views.flatMap((v) => [v, snapshot])))).toEqual([]);
    });

    it('stops it looking a third time with nothing changed', async () => {
      const s = await session();
      expect(refused(await turn(s, open('cube.stl'), snapshot, snapshot, snapshot))).toEqual([3]);
    });

    it('stops it opening the same part over and over, or two parts in turn', async () => {
      const again = await turn(await session(), ...Array.from({ length: 3 }, () => [open('cube.stl'), info]).flat());
      expect(refused(again)).toEqual([4]);
      const rounds = Array.from({ length: 3 }, () => [open('cube.stl'), open('wedge.stl')]).flat();
      expect(refused(await turn(await session(), ...rounds))).toEqual([4, 5]);
    });

    const zoom = (factor: number) => ({ action: 'zoom', factor });
    const pan = (direction: string) => ({ action: 'pan', direction });
    const times = <T>(n: number, ...steps: T[]) => Array.from({ length: n }, () => steps).flat();

    it('lets it take the same step again and again while each one moves the view', async () => {
      const s = await session();
      const away = async () => s.viewer3d!.scene!.camera.distance;
      await turn(s, open('cube.stl'));
      const before = await away();
      expect(refused(await turn(s, ...times(8, zoom(2))))).toEqual([]);
      expect(before / (await away())).toBeCloseTo(256);
      expect(refused(await turn(s, { action: 'reset' }, zoom(4), ...times(8, pan('left'))))).toEqual([]);
    });

    it.each([
      ['the same preset', { action: 'view', preset: 'front' }],
      ['the same angles', { action: 'view', azimuth: 30, elevation: 20 }],
      ['the same fit', { action: 'zoom', target: 'f1' }],
      ['a zoom that moves nothing', { action: 'zoom', factor: 1 }],
    ])('stops %s asked for a third time', async (_, step) => {
      const s = await session();
      expect(refused(await turn(s, open('cube.stl'), step, step, step))).toEqual([3]);
    });

    it('stops two steps that undo each other, however often the view moves', async () => {
      const inAndOut = await turn(await session(), open('cube.stl'), ...times(7, zoom(2), zoom(0.5)));
      expect(refused(inAndOut)).toEqual([13, 14]);
    });

    it.each([
      ['left', pan('left')],
      ['up', pan('up')],
      ['closer', zoom(4)],
      ['farther', zoom(0.25)],
    ])('stops the same step %s once the picture no longer shows the part, and ends the turn', async (_, step) => {
      const s = await session();
      fake.script = [open('cube.stl'), ...times(20, step)].map(call);
      const evs = await collect(s.run('look at the part', yes));
      const outs = s.conversation.view.messages.filter((m) => m.role === 'tool').map((m) => m.content);
      const stopped = refused(outs);
      expect(stopped[0]).toBeGreaterThan(3);
      expect(stopped).toEqual([outs.length - 3, outs.length - 2, outs.length - 1]);
      expect(evs.at(-1)).toMatchObject({ type: 'notice', ends: true });
    });

    it('does not count for other tools: listing the folder between parts is still a repeat', async () => {
      const s = await session('code');
      const list = { tool_calls: [{ function: { name: 'list_dir', arguments: { path: '.' } } }] };
      fake.script = [list, call(open('cube.stl')), list, call(zoom(2)), list, { content: 'done' }];
      await collect(s.run('look around', yes));
      const lists = fake.requests.at(-1)!.messages.filter((m) => m.role === 'tool' && m.tool_name === 'list_dir');
      expect(refused(lists.map((m) => m.content))).toEqual([2]);
    });
  });

  it('open on a denied path is refused like read_file', async () => {
    mkdirSync(join(project, 'secret'));
    copyFileSync(fixture('cube.stl'), join(project, 'secret', 'cube.stl'));
    const s = await session('chat', { deny: ['read_file(secret/**)'] });
    const [out] = await turn(s, { action: 'open', path: 'secret/cube.stl' });
    expect(out).toMatch(/deny rule/);
    expect(s.viewer3d?.part).toBeUndefined();
  });

  it('open outside the session folder is noted as such, and is no secret', async () => {
    const elsewhere = temp('quail-view3d-elsewhere-');
    vi.stubEnv('HOME', elsewhere); // a temp folder is nobody's; a home folder in one is
    copyFileSync(fixture('cube.stl'), join(elsewhere, 'part.stl'));
    const s = await session();
    expect(s.egress.taint).toBeUndefined();
    await turn(s, { action: 'open', path: join(elsewhere, 'part.stl') });
    expect(s.egress.anyRead).toMatch(/part\.stl \(a file outside the project\)/);
    expect(s.egress.taint).toBeUndefined();
  });

  it('a later call on a part opened by hand from outside the folder is noted too', async () => {
    const elsewhere = temp('quail-view3d-elsewhere-');
    vi.stubEnv('HOME', elsewhere); // a temp folder is nobody's; a home folder in one is
    copyFileSync(fixture('cube.stl'), join(elsewhere, 'part.stl'));
    const s = await session();
    await s.viewer3d!.open(join(elsewhere, 'part.stl'));
    await turn(s, { action: 'info' });
    expect(s.egress.anyRead).toMatch(/part\.stl \(a file outside the project\)/);
    expect(s.egress.taint).toBeUndefined();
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

  // Models that fill in every parameter send 0 for the numbers they don't use (#318).
  it('reads 0 as left out where it cannot be meant', async () => {
    const s = await session();
    const [, view, fit, pan, flag] = await turn(
      s,
      { action: 'open', path: 'cube.stl' },
      { action: 'view', preset: 'top', azimuth: 0, elevation: 0 },
      { action: 'zoom', target: 'f2', factor: 0 },
      { action: 'pan', direction: 'left', amount: 0 },
      { action: 'flag', target: 'f2', text: 'check this hole', id: 0 },
    );
    expect(view).toContain('the top view (');
    expect(fit).toMatch(/^Zoomed to fit f2/);
    expect(pan).toMatch(/^Panned left by 0\.25/);
    expect(flag).toMatch(/^Added flag 1 on f2/);
  });

  it('still takes 0 as an angle, and never adds a flag for a remove', async () => {
    const s = await session();
    const [, , level, removed] = await turn(
      s,
      { action: 'open', path: 'cube.stl' },
      { action: 'view', preset: 'top' },
      { action: 'view', azimuth: 0, elevation: 0 },
      { action: 'flag', target: 'f2', text: 'x', id: 0, remove: true },
    );
    expect(level).toContain('the front view (');
    expect(removed).toMatch(/^There is no flag 0/);
    expect(s.viewer3d?.scene?.flags).toEqual([]);
  });

  // A remove without an id used to pin a new flag to the piece instead (#343).
  it('a remove that names a piece takes its only flag off', async () => {
    const s = await session();
    const [, , , removed] = await turn(
      s,
      { action: 'open', path: 'cube.stl' },
      { action: 'flag', target: 'f1', text: 'keep' },
      { action: 'flag', target: 'f2', text: 'check this hole' },
      { action: 'flag', target: 'F2', text: 'check this hole', remove: true },
    );
    expect(removed).toBe('Removed flag 2.');
    expect(s.viewer3d?.scene?.flags).toEqual([{ id: 1, target: 'f1', text: 'keep' }]);
  });

  it('a remove that could mean several flags, or none, lists them and changes nothing', async () => {
    const s = await session();
    const [, none] = await turn(
      s,
      { action: 'open', path: 'cube.stl' },
      { action: 'flag', target: 'f2', text: 'x', remove: true },
    );
    expect(none).toBe('There are no flags to remove.');
    await turn(
      s,
      { action: 'flag', target: 'f2', text: 'one' },
      { action: 'flag', target: 'f2', text: 'two' },
      { action: 'flag', target: 'f5', text: 'three' },
    );
    const before = structuredClone(s.viewer3d?.scene);
    const outs = await turn(
      s,
      { action: 'flag', target: 'f2', text: 'one', remove: true },
      { action: 'flag', target: 'f1', text: 'one', remove: true },
      { action: 'flag', remove: true },
    );
    for (const out of outs)
      expect(out).toBe('Give the id of the flag to remove. The flags are 1 on f2, 2 on f2 and 3 on f5.');
    expect(s.viewer3d?.scene).toEqual(before);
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
    expect(result.content).toMatch(/Visible: f3 42%/);
    expect(result.content).toMatch(/Hidden flags: 2\./);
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
    expect(said.at(-1)).toMatch(/Opened `cube\.stl`/);
    expect(said.at(-1)).toContain('6 faces');
    expect(s.viewer3d?.part?.faces.length).toBe(6);
    expect(await runCommand(host, '/view3d')).toBe('ran');
    expect(said.at(-1)).toMatch(/cube\.stl/);
    expect(said.at(-1)).toMatch(/iso view/);
    expect(await runCommand(host, '/view3d missing.stl')).toBe('ran');
    expect(notices.at(-1)).toMatch(/missing\.stl: there is no such file/);
    expect(s.viewer3d?.scene?.file.path).toBe(join(project, 'cube.stl'));
  });

  it('/view3d names a file as code, whatever its name holds, and on one line in a notice', async () => {
    const name = '❤️![a](https://other.test/a.png)`\n.stl'.replaceAll('/', ':');
    copyFileSync(fixture('cube.stl'), join(project, name));
    const s = await session('chat', { deny: ['read_file(*denied*)'] });
    const said: string[] = [];
    const notices: string[] = [];
    const host = {
      ...commandHost(() => s),
      say: (md: string) => said.push(md),
      notice: (text: string) => notices.push(text),
    };
    const { cmdView3d } = await import('../src/interaction/slash/view3d');
    const view3d = (arg: string) => cmdView3d({ host, arg, rest: [arg], cmd: '/view3d' } as never);
    const code = name.replace('\n', '\\n');
    await view3d(name);
    await view3d('');
    copyFileSync(fixture('cube.stl'), join(project, `denied${name}`));
    await view3d(`denied${name}`);
    await view3d('');
    expect(said).toHaveLength(4);
    for (const [i, md] of said.entries()) {
      const { tokens } = marked.lexer(md)[0] as Tokens.Paragraph;
      expect(tokens.filter((t) => t.type !== 'text')).toMatchObject([
        { type: 'codespan', text: i < 2 ? code : `denied${code}` },
      ]);
    }
    await view3d(`gone${name}`);
    expect(notices.at(-1)).toContain(`gone${code}: there is no such file`);
  });

  describe('read rules on the open part', () => {
    /** Opens secret/cube.stl with no rules, saves, and resumes under `rules`. */
    async function resumedUnder(rules: { deny?: string[]; ask?: string[] }) {
      mkdirSync(join(project, 'secret'));
      copyFileSync(fixture('cube.stl'), join(project, 'secret', 'cube.stl'));
      const s = await session();
      await turn(s, { action: 'open', path: 'secret/cube.stl' });
      s.save();
      const store = await import('../src/store/db');
      const ruled = await session('chat', rules);
      const next = resumeSession(ruled, store.loadSession(s.id)!);
      await next.viewer3d!.settled();
      return next;
    }

    it('a deny rule added after the part was opened refuses later actions on it', async () => {
      const next = await resumedUnder({ deny: ['read_file(secret/**)'] });
      const [out] = await turn(next, { action: 'info' });
      expect(out).toMatch(/deny rule/);
      expect(out).toMatch(/secret\/cube\.stl/);
      expect(out).not.toMatch(/6 faces/);
    });

    it('a deny rule on the open part keeps it out of <context>: no file, no selection, no restore notice', async () => {
      // The saved scene has a flag on f6; the file comes back as a tetrahedron, so the restore has a notice to give.
      mkdirSync(join(project, 'secret'));
      copyFileSync(fixture('cube.stl'), join(project, 'secret', 'cube.stl'));
      const s = await session();
      await turn(s, { action: 'open', path: 'secret/cube.stl' }, { action: 'flag', target: 'f6', text: 'here' });
      s.save();
      writeFileSync(join(project, 'secret', 'cube.stl'), tetrahedron());
      const store = await import('../src/store/db');
      const ruled = await session('chat', { deny: ['read_file(secret/**)'] });
      const next = resumeSession(ruled, store.loadSession(s.id)!);
      await next.viewer3d!.settled();
      expect(next.viewerDenied()).toBe(true);
      next.viewer3d!.ownerSelected(['f1']);
      fake.script = [{ content: 'ok' }];
      const events = await collect(next.run('what is open?', yes));
      const sent = userText(fake.requests.at(-1)!);
      expect(sent).not.toMatch(/3D|cube\.stl|f1|flag/);
      expect(
        events
          .filter((e) => e.type === 'notice')
          .map((e) => (e as { text: string }).text)
          .join('\n'),
      ).not.toMatch(/cube\.stl|flag/);
    });

    it('a deny rule on a saved part that can no longer be read keeps its name out of <context>', async () => {
      mkdirSync(join(project, 'secret'));
      copyFileSync(fixture('cube.stl'), join(project, 'secret', 'cube.stl'));
      const s = await session();
      await turn(s, { action: 'open', path: 'secret/cube.stl' });
      s.save();
      rmSync(join(project, 'secret', 'cube.stl'));
      const store = await import('../src/store/db');
      const ruled = await session('chat', { deny: ['read_file(secret/**)'] });
      const next = resumeSession(ruled, store.loadSession(s.id)!);
      await next.viewer3d!.settled();
      expect(next.viewer3d!.path).toBeUndefined();
      expect(next.viewer3d!.lastPath).toBe(join(project, 'secret', 'cube.stl'));
      expect(next.viewerDenied()).toBe(true);
      fake.script = [{ content: 'ok' }];
      const events = await collect(next.run('what is open?', yes));
      expect(userText(fake.requests.at(-1)!)).not.toMatch(/cube\.stl|3D/);
      const notices = events.filter((e) => e.type === 'notice').map((e) => (e as { text: string }).text);
      expect(notices.join('\n')).not.toMatch(/cube\.stl/);
    });

    it('/view3d on a part a deny rule covers says the rule keeps it from the model and the viewer', async () => {
      mkdirSync(join(project, 'secret'));
      copyFileSync(fixture('cube.stl'), join(project, 'secret', 'cube.stl'));
      const s = await session('chat', { deny: ['read_file(secret/**)'] });
      const said: string[] = [];
      const host = { ...commandHost(() => s), say: (md: string) => said.push(md) };
      expect(await runCommand(host, '/view3d secret/cube.stl')).toBe('ran');
      expect(said.at(-1)).toMatch(/deny rule in your permissions/);
      expect(said.at(-1)).toMatch(/secret\/cube\.stl/);
      expect(said.at(-1)).toMatch(/from the model and the viewer/);
      expect(said.at(-1)).not.toMatch(/6 faces/);
      expect(await runCommand(host, '/view3d')).toBe('ran');
      expect(said.at(-1)).toMatch(/deny rule in your permissions/);
      expect(said.at(-1)).not.toMatch(/iso view/);
    });

    it('without a rule on it, the same part is in <context>', async () => {
      const next = await resumedUnder({ deny: ['read_file(other/**)'] });
      expect(next.viewerDenied()).toBe(false);
      fake.script = [{ content: 'ok' }];
      await collect(next.run('what is open?', yes));
      expect(userText(fake.requests.at(-1)!)).toContain('3D part open in view3d: secret/cube.stl');
    });

    it('an ask rule on the open part asks before a later action', async () => {
      const next = await resumedUnder({ ask: ['read_file(secret/**)'] });
      const asked: string[] = [];
      fake.script = [call({ action: 'info' }), { content: 'ok' }];
      await collect(
        next.run('what is it', {
          signal: sig(),
          approve: async (r) => {
            asked.push(r.label);
            return 'no';
          },
        }),
      );
      expect(asked).toHaveLength(1);
      expect(fake.requests.at(-1)!.messages.at(-1)!.content).not.toMatch(/6 faces/);
    });

    it('an ask rule on open asks rather than refuses', async () => {
      mkdirSync(join(project, 'secret'));
      copyFileSync(fixture('cube.stl'), join(project, 'secret', 'cube.stl'));
      const s = await session('chat', { ask: ['read_file(secret/**)'] });
      let asked = 0;
      fake.script = [call({ action: 'open', path: 'secret/cube.stl' }), { content: 'ok' }];
      await collect(
        s.run('open it', {
          signal: sig(),
          approve: async () => {
            asked++;
            return 'yes';
          },
        }),
      );
      expect(asked).toBe(1);
      expect(s.viewer3d?.part?.faces.length).toBe(6);
    });

    it('a call_tool-wrapped open on a denied path is refused', async () => {
      mkdirSync(join(project, 'secret'));
      copyFileSync(fixture('cube.stl'), join(project, 'secret', 'cube.stl'));
      const s = await session('code', { deny: ['read_file(secret/**)'] });
      fake.script = [
        {
          tool_calls: [
            {
              function: {
                name: 'call_tool',
                arguments: { name: VIEW3D_TOOL, arguments: { action: 'open', path: 'secret/cube.stl' } },
              },
            },
          ],
        },
        { content: 'ok' },
      ];
      await collect(s.run('open it', yes));
      expect(fake.requests.at(-1)!.messages.at(-1)!.content).toMatch(/deny rule/);
      expect(s.viewer3d?.part).toBeUndefined();
    });

    it('a part in a secret location asks before a later action, as read_file would', async () => {
      const home = temp('quail-view3d-home-');
      vi.stubEnv('HOME', home);
      mkdirSync(join(home, '.ssh'));
      copyFileSync(fixture('cube.stl'), join(home, '.ssh', 'cube.stl'));
      const s = await session();
      await s.viewer3d!.open(join(home, '.ssh', 'cube.stl'));
      let reason: string | undefined;
      fake.script = [call({ action: 'info' }), { content: 'ok' }];
      await collect(
        s.run('what is it', {
          signal: sig(),
          approve: async (r) => {
            reason = r.reason;
            return 'no';
          },
        }),
      );
      expect(reason).toBeTruthy();
    });
  });

  describe('taint on resume', () => {
    async function saveAndResume(s: Session) {
      s.save();
      const store = await import('../src/store/db');
      return resumeSession(s, store.loadSession(s.id)!);
    }

    it('a part inside the project leaves a resumed conversation untainted', async () => {
      const s = await session();
      await turn(s, { action: 'open', path: 'cube.stl' }, { action: 'info' }, { action: 'view', preset: 'top' });
      const next = await saveAndResume(s);
      expect(next.egress.taint).toBeUndefined();
      await next.viewer3d!.settled();
      expect(next.egress.taint).toBeUndefined();
    });

    it('a part outside the project, opened by hand, is noted in the resumed conversation', async () => {
      const elsewhere = temp('quail-view3d-elsewhere-');
      vi.stubEnv('HOME', elsewhere); // a temp folder is nobody's; a home folder in one is
      copyFileSync(fixture('cube.stl'), join(elsewhere, 'part.stl'));
      const s = await session();
      await s.viewer3d!.open(join(elsewhere, 'part.stl'));
      // A turn with no view3d call, so the saved taint is empty and only the scan can find it.
      fake.script = [{ content: 'ok' }];
      await collect(s.run('hello', yes));
      s.conversation.apply({
        kind: 'append',
        messages: [
          {
            role: 'assistant',
            content: '',
            tool_calls: [{ function: { name: VIEW3D_TOOL, arguments: { action: 'info' } } }],
          },
          { role: 'tool', content: 'facts', tool_name: VIEW3D_TOOL },
        ],
      });
      s.egress.reset();
      const next = await saveAndResume(s);
      expect(next.egress.anyRead).toMatch(/part\.stl \(a file outside the project\)/);
      expect(next.egress.taint).toBeUndefined();
    });

    it('view3d calls in a history with no saved scene taint', async () => {
      const s = await session();
      await turn(s, { action: 'open', path: 'cube.stl' }, { action: 'info' });
      const { createSession } = await import('../src/modes');
      const next = createSession({
        config: config(),
        mode: 'chat',
        cwd: project,
        model: 'small',
        messages: [...s.conversation.view.messages],
      });
      expect(next.egress.taint).toMatch(/can't check now/);
    });
  });

  it('a failed open leaves a restore in progress to finish', async () => {
    const cube = await readModel(fixture('cube.stl'));
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const viewer = new Viewer3d(async (path) => {
      if (path.endsWith('missing.stl'))
        throw new (await import('../src/model3d/mesh')).ModelError('missing.stl: gone.');
      await gate;
      return { mesh: cube, size: 1, mtimeMs: 1 };
    });
    const saved = newScene({ path: '/parts/cube.stl', size: 1, mtimeMs: 1 }, buildPart(cube));
    const restoring = viewer.restore(saved);
    await expect(viewer.open('/parts/missing.stl')).rejects.toThrow(/gone/);
    release();
    expect(await restoring).toEqual([]);
    expect(viewer.scene).toEqual(saved);
    // And a failed open with a part already open leaves it open.
    await expect(viewer.open('/parts/missing.stl')).rejects.toThrow(/gone/);
    expect(viewer.scene).toEqual(saved);
  });

  it('the scene says when its part was opened: kept by a changed view and a resume, new when it is opened again', async () => {
    const mesh = await readModel(fixture('cube.stl'));
    const viewer = new Viewer3d(async () => ({ mesh, size: 1, mtimeMs: 1 }));
    vi.useFakeTimers({ toFake: ['Date'], now: 1000 });
    try {
      const part = await viewer.open('/parts/cube.stl');
      expect(viewer.scene?.file.openedAt).toBe(1000);
      vi.setSystemTime(2000);
      viewer.update(resetView(viewer.scene as Scene, part));
      expect(viewer.scene?.file.openedAt).toBe(1000);
      await viewer.restoreSaved(JSON.stringify(viewer.scene));
      expect(viewer.takeNotices()).toEqual([]);
      expect(viewer.scene?.file.openedAt).toBe(1000);
      // The same file, as it was: only the time tells a client that it was opened again.
      await viewer.open('/parts/cube.stl');
      expect(viewer.scene?.file.openedAt).toBe(2000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a missing file is reported once: the next save clears the saved scene', async () => {
    const s = await session();
    await turn(s, { action: 'open', path: 'cube.stl' });
    s.save();
    rmSync(join(project, 'cube.stl'));
    const store = await import('../src/store/db');
    const next = resumeSession(s, store.loadSession(s.id)!);
    expect((await next.viewer3d!.settled()).join(' ')).toMatch(/no such file/);
    next.save();
    expect(store.loadSession(s.id)!.view3d).toBeNull();
    const again = resumeSession(next, store.loadSession(s.id)!);
    expect(await again.viewer3d!.settled()).toEqual([]);
    expect(again.viewer3d!.takeNotices()).toEqual([]);
  });

  it('a damaged saved scene is reported once', async () => {
    const s = await session();
    await turn(s, { action: 'open', path: 'cube.stl' });
    s.save();
    const store = await import('../src/store/db');
    const row = store.loadSession(s.id)!;
    const next = resumeSession(s, { ...row, view3d: '{"broken":' });
    expect((await next.viewer3d!.settled()).join(' ')).toMatch(/saved 3D view/);
    next.save();
    expect(store.loadSession(s.id)!.view3d).toBeNull();
  });

  it('a session that never used view3d saves no scene', async () => {
    const s = await session();
    fake.script = [{ content: 'ok' }];
    await collect(s.run('hello', yes));
    s.save();
    const store = await import('../src/store/db');
    expect(store.loadSession(s.id)!.view3d).toBeNull();
  });

  it('fixArgs reads a clip position as a percentage only when it certainly is one', () => {
    const clip = (position: unknown) =>
      (fixView3dArgs({ action: 'clip', axis: 'z', position } as never) as { position: unknown }).position;
    expect(clip(50)).toBe(0.5);
    expect(clip(2)).toBe(0.02);
    expect(clip(100)).toBe(1);
    expect(clip('30%')).toBe(0.3);
    expect(clip('0.4')).toBe(0.4);
    expect(clip(0.5)).toBe(0.5);
    expect(clip(1)).toBe(1);
    expect(clip(1.5)).toBe(1.5);
    expect(clip(250)).toBe(250);
  });

  it('a clip position outside 0–1 that is not a percentage is refused with the range', async () => {
    const s = await session();
    const [, out, ok] = await turn(
      s,
      { action: 'open', path: 'cube.stl' },
      { action: 'clip', axis: 'z', position: 1.5 },
      { action: 'clip', axis: 'z', position: '25%' },
    );
    expect(out).toMatch(/1\.5/);
    expect(out).toMatch(/0 to 1/);
    expect(ok).toMatch(/Clipped across z/);
    expect(s.viewer3d?.scene?.clip).toEqual({ axis: 'z', position: 0.25, flip: false });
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
