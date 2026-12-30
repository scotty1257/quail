import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, ApprovalRequest, Session } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { listPictures, readPicture } from '../src/images/library';
import { Pictures } from '../src/images/pictures';
import { createSession } from '../src/modes';
import { agentsDir } from '../src/paths';
import { imageGenTool } from '../src/tools/imagegen';
import { type ToolContext, type ToolDef, type ToolResult, toOllamaTool, traitsByName } from '../src/tools/registry';
import { traitsOf } from '../src/tools/traits';
import { FakeOllama, type Reply } from './fake-ollama';
import { DRAWN, ENDLESS, FakeSd, fakeImageServer } from './fake-sd';
import { HOLDS_NOTHING, realTempDir, tempDir } from './helpers';
import { png } from './picture-files';

/** generate_image where the pictures are drawn on this Mac. test/imagegen.test.ts has it with OpenRouter. */

const LOCAL: Config = { ...DEFAULTS, images: { ...DEFAULTS.images, local: true } };
const HOSTED: Config = { ...DEFAULTS, images: { ...DEFAULTS.images, local: false } };
/** Nothing of a drawing here may use it, whatever goes wrong. */
const fetchImpl = vi.fn(async () => {
  throw new Error('asked OpenRouter');
}) as unknown as typeof fetch;

let sd: FakeSd;
let pictures: Pictures;
let cwd: string;
beforeEach(() => {
  vi.stubEnv('QUAIL_DATA_DIR', join(tempDir('imagegen-local'), 'data'));
  vi.stubEnv('OPENROUTER_API_KEY', '');
  sd = new FakeSd();
  pictures = new Pictures({ config: LOCAL, server: fakeImageServer(sd) });
  cwd = realTempDir('imagegen-local');
});
afterEach(() => {
  expect(fetchImpl).not.toHaveBeenCalled();
  vi.mocked(fetchImpl).mockClear();
  pictures.close();
  vi.unstubAllEnvs();
});

const ctx = (over: Partial<ToolContext> = {}): ToolContext => ({
  ...{ cwd, config: LOCAL, signal: new AbortController().signal },
  ...HOLDS_NOTHING,
  ...over,
});
const localTool = (): ToolDef => imageGenTool(LOCAL, { fetchImpl, pictures, platform: 'darwin' });
const draw = async (args: { prompt: string; image?: string }, over: Partial<ToolContext> = {}) =>
  (await localTool().run(args, ctx(over))) as ToolResult;

describe('generate_image on this Mac', () => {
  it('draws without a key, keeps the picture in the library and saves it in the project', async () => {
    const said: string[] = [];
    const paidFor = vi.fn();
    const result = await draw({ prompt: '--x "é"\n🦉 @no' }, { progress: (text) => said.push(text), paidFor });
    expect(result.isError).toBeFalsy();
    expect(result.output).toMatch(
      /^Saved the picture to \.quail\/images\/\d{4}-\d{2}-\d{2}-[0-9a-f]{8}\.png\. The user can already see it, so don't open it to show them\.$/,
    );
    expect(result.shownImages).toEqual([{ path: expect.stringContaining(cwd), mime: 'image/png' }]);
    expect(readFileSync(result.shownImages![0].path).equals(DRAWN)).toBe(true);

    expect(sd.bodies).toHaveLength(1);
    expect(sd.bodies[0]).toMatchObject({ prompt: '--x "é"\n🦉 @no', width: 1024, height: 1024 });
    const [kept, ...others] = listPictures();
    expect(others).toEqual([]);
    expect(kept).toMatchObject({ prompt: '--x "é"\n🦉 @no', shape: 'square', quality: 'quick' });
    expect(readPicture(kept.id, 'full')?.equals(DRAWN)).toBe(true);

    expect(said).toContain('Starting the image model');
    expect(said).toContain('Drawing, step 3 of 8');
    expect(said.join()).not.toContain('🦉');
    expect(paidFor).not.toHaveBeenCalled();
  });

  it('draws in a conversation that holds what the owner keeps on this Mac', async () => {
    const carries = () => ({ holds: ['mail' as const], background: false, shared: [] });
    expect((await draw({ prompt: 'a quail' }, { carries })).isError).toBeFalsy();
  });

  it('edits a picture of the project', async () => {
    const source = png(40, 24);
    writeFileSync(join(cwd, 'in.png'), source);
    expect((await draw({ prompt: 'make it blue', image: 'in.png' })).isError).toBeFalsy();
    expect(sd.bodies[0].ref_images).toEqual([source.toString('base64')]);
  });

  it('says so when the picture to edit is missing or no picture, and draws nothing', async () => {
    expect(await draw({ prompt: 'x', image: 'nope.png' })).toMatchObject({
      isError: true,
      output: 'Image not found: nope.png.',
    });
    writeFileSync(join(cwd, 'a.txt'), 'hello');
    expect(await draw({ prompt: 'x', image: 'a.txt' })).toMatchObject({
      isError: true,
      output: 'That file is not a picture quail can read.',
    });
    expect(sd.bodies).toEqual([]);
  });

  it('says why a drawing failed, and makes it nowhere else', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'k');
    sd.drawings.push([{ status: 'failed', error: 'out of memory' }]);
    const failed = await draw({ prompt: 'a quail' });
    expect(failed).toMatchObject({ isError: true, output: expect.stringMatching(/out of memory.*Close other models/) });
    expect(existsSync(join(cwd, '.quail'))).toBe(false);

    pictures = new Pictures({ config: { ...LOCAL, images: { ...LOCAL.images, model: join(cwd, 'gone') } } });
    expect(await draw({ prompt: 'a quail' })).toMatchObject({
      isError: true,
      output: expect.stringContaining('is missing'),
    });
  });

  it('stops the drawing with the turn', async () => {
    sd.drawings.push(ENDLESS);
    const stop = new AbortController();
    const drawing = draw(
      { prompt: 'a quail' },
      { signal: stop.signal, progress: (text) => text === 'Drawing, step 3 of 8' && stop.abort() },
    );
    await expect(drawing).rejects.toMatchObject({ name: 'AbortError' });
    expect(pictures.jobs().map(({ state }) => state)).toEqual(['stopped']);
    expect(listPictures()).toEqual([]);

    await expect(draw({ prompt: 'a quail' }, { signal: AbortSignal.abort() })).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(pictures.jobs()).toHaveLength(1);
  });

  it('tells the model when the owner stopped it on the Pictures page, and the turn goes on', async () => {
    sd.drawings.push(ENDLESS);
    const progress = (text: string) => {
      if (text === 'Drawing, step 3 of 8') pictures.stop(pictures.jobs()[0].id);
    };
    expect(await draw({ prompt: 'a quail' }, { progress })).toMatchObject({
      isError: true,
      output: 'The user stopped the drawing.',
    });
  });
});

describe('what generate_image is', () => {
  it('is the same to the model wherever it draws', () => {
    const sent = [LOCAL, HOSTED].flatMap((config) =>
      (['darwin', 'linux'] as const).map((platform) =>
        JSON.stringify(toOllamaTool(imageGenTool(config, { platform }))),
      ),
    );
    expect(new Set(sent).size).toBe(1);
  });

  it('sends nothing out only where it draws here, and its name alone always counts as sending', () => {
    const on = (config: Config, platform: NodeJS.Platform) => traitsOf(imageGenTool(config, { platform }));
    expect(on(LOCAL, 'darwin')).toMatchObject({ sendsOut: false, underReadRules: true });
    expect(on(LOCAL, 'linux').sendsOut).toBe(true);
    expect(on(HOSTED, 'darwin').sendsOut).toBe(true);
    expect(traitsByName('generate_image').sendsOut).toBe(true);
  });
});

describe('a call of generate_image in a conversation', () => {
  const fake = new FakeOllama();
  beforeAll(() => fake.start());
  afterAll(() => fake.close());
  beforeEach(async () => {
    await fake.idle();
    fake.reset();
  });

  const call = (name: string, args: Record<string, unknown>): Reply => ({
    tool_calls: [{ function: { name, arguments: args } }],
  });
  const asksFor = (args: Record<string, unknown>) => call('generate_image', args);

  async function converse(script: Reply[], set: (s: Session) => void = () => {}, mode: 'chat' | 'code' = 'chat') {
    const config: Config = {
      ...structuredClone(LOCAL),
      ...{ host: fake.host, grounding: 'off', checkpoints: false, escalateAfter: 0 },
      models: { ...DEFAULTS.models, code: 'small', chat: 'small', heavy: 'small', fast: 'small' },
    };
    const s = await createSession({ config, mode, cwd, model: 'small' });
    s.tools = s.tools.map((t) => (t.name === 'generate_image' ? localTool() : t));
    set(s);
    fake.script = [...script, { content: 'Done.' }];
    const asked: ApprovalRequest[] = [];
    const events: AgentEvent[] = [];
    const approve = async (request: ApprovalRequest) => {
      asked.push(request);
      return request.tool.name === 'generate_image' ? ('yes' as const) : ('no' as const);
    };
    for await (const e of s.run('Draw a quail.', { signal: new AbortController().signal, approve })) events.push(e);
    return { asked, ends: events.flatMap((e) => (e.type === 'tool_end' ? [e.result] : [])) };
  }

  it('asks nobody, with auto mode off and a secret in the conversation', async () => {
    writeFileSync(join(cwd, '.env'), 'KEY=abcdef123456');
    const { asked, ends } = await converse([call('read_file', { path: '.env' }), asksFor({ prompt: 'a quail' })]);
    expect(asked.filter(({ tool }) => tool.name === 'generate_image')).toEqual([]);
    expect(ends.at(-1)).toMatchObject({ output: expect.stringContaining('Saved the picture') });
  });

  it('asks before it edits a secret picture, which then counts as read', async () => {
    const secrets = join(process.env.HOME ?? '', '.ssh');
    mkdirSync(secrets, { recursive: true });
    const image = join(secrets, 'key.png');
    writeFileSync(image, png(40, 24));
    const { asked } = await converse(
      [asksFor({ prompt: 'make it blue', image }), call('fetch_url', { url: 'https://quail.example/' })],
      (s) => {
        s.auto = true;
      },
    );
    expect(asked.map(({ tool }) => tool.name)).toEqual(['generate_image', 'fetch_url']);
    expect(asked[0].reason).toContain('.ssh');
  });

  it('is refused in plan mode', async () => {
    const { ends } = await converse([asksFor({ prompt: 'a quail' })], (s) => {
      s.planMode = true;
    });
    expect(ends[0]).toMatchObject({ isError: true, summary: 'plan mode: read-only' });
    expect(sd.bodies).toEqual([]);
  });

  it('is not given to a subagent in plan mode either', async () => {
    mkdirSync(agentsDir(), { recursive: true });
    writeFileSync(
      join(agentsDir(), 'painter.md'),
      '---\ndescription: Paints\ntools: read_file, generate_image\n---\nYou paint.',
    );
    const paint = call('call_tool', { name: 'generate_image', arguments: { prompt: 'a quail' } });
    const script = [call('task', { task: 'Paint a quail', agent: 'painter' }), paint, { content: 'Not painted.' }];
    await converse(
      script,
      (s) => {
        s.planMode = true;
      },
      'code',
    );
    const asChild = fake.requests[1].messages.map(({ content }) => content).join('\n');
    expect(asChild).toContain('Tools you may use here: read_file.');
    expect(sd.bodies).toEqual([]);
  });

  it('follows a deny rule on read_file for the picture to edit', async () => {
    writeFileSync(join(cwd, 'private.png'), png(40, 24));
    const { ends } = await converse([asksFor({ prompt: 'x', image: 'private.png' })], (s) => {
      s.settings.rules.deny.push('read_file(private*)');
    });
    expect(ends[0]).toMatchObject({ isError: true, summary: 'blocked by permissions' });
    expect(sd.bodies).toEqual([]);
  });
});
