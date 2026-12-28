import { copyFileSync, existsSync, linkSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Message } from 'ollama';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { StoredMessage } from '../src/agent/request';
import type { AgentEvent, Session } from '../src/agent/session';
import { isShareable } from '../src/agent/sharedpicture';
import { CONFIG_TEMPLATE, type Config, DEFAULTS, type Mode, readConfig } from '../src/config';
import { CONFIG_FIELDS } from '../src/config/fields';
import { openedPicture } from '../src/documents/picture';
import { SessionHub } from '../src/engine/hub';
import type { Frame } from '../src/engine/protocol/frames';
import { forkSession, savedConversation } from '../src/interaction/lifecycle';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import type { McpClient } from '../src/mcp/client';
import { mcpToolDefs } from '../src/mcp/tools';
import { pictureSize } from '../src/mockup/picture';
import { createSession } from '../src/modes';
import { loadSettings, trustProject } from '../src/settings';
import * as store from '../src/store/db';
import { builtinTool, defineTool, type ToolDef } from '../src/tools/registry';
import type { FilePlace } from '../src/util/plainfile';
import { fakeChrome, page } from './fake-chrome';
import type { Reply } from './fake-ollama';
import { FakeOpenAI } from './fake-openai';
import { realTempDir, stubHome } from './helpers';
import { png } from './picture-files';

/**
 * `[share] toolPictures = true`: pictures that quail's own tools take of pages, mockups, 3D views and picture files may
 * go to a hosted model that takes pictures. Nothing else a tool took ever does, nor any of them without the setting.
 */

const OPENROUTER = 'https://openrouter.ai/api';
const RIVAL = 'https://api.rival.test';
const CLAUDE = 'openrouter/anthropic/claude-opus-5.6';
const GPT = 'openrouter/openai/gpt-6';
const LOCAL = 'near/seer';
const TURNS = { timeout: 30_000 };

const router = new FakeOpenAI('openai');
const rival = new FakeOpenAI('openai');
const local = new FakeOpenAI('llama');
const servers = [router, rival, local];

/** Each tool's picture is of another size, so that a request shows whose it carries. */
const PICTURES = {
  mockup: png(4, 2).toString('base64'),
  view3d: png(4, 3).toString('base64'),
  read_file: '',
  screen: png(4, 5).toString('base64'),
  server: png(4, 6).toString('base64'),
  unknown: png(4, 7).toString('base64'),
};
/** The picture file as it is on disk. */
const FILE = png(4, 4);
const MINE = png(5, 5).toString('base64');

let cwd = '';
let home = '';

const inCatalogue = (id: string, vision: boolean) => ({
  id,
  name: id,
  context_length: 200_000,
  pricing: { prompt: '0', completion: '0' },
  supported_parameters: ['tools', 'reasoning'],
  architecture: { input_modalities: vision ? ['text', 'image'] : ['text'] },
});
const CATALOGUE = [
  inCatalogue('anthropic/claude-opus-5.6', true),
  inCatalogue('openai/gpt-6', true),
  inCatalogue('blind/m1', false),
];
/** What OpenRouter's public list answers; undefined: it can't be reached. */
let catalogue: object[] | undefined;

beforeAll(async () => {
  await Promise.all(servers.map((s) => s.start()));
  // On a Mac read_file draws each picture anew.
  const drawn = await openedPicture(FILE, new AbortController().signal);
  if (drawn) PICTURES.read_file = drawn.toString('base64');
});
afterAll(() => {
  for (const s of servers) s.close();
  store.closeDb();
});
beforeEach(() => {
  for (const s of servers) s.reset();
  local.vision = true;
  catalogue = CATALOGUE;
  home = realTempDir('shared-home');
  stubHome(home);
  vi.stubEnv('QUAIL_DATA_DIR', join(home, 'data'));
  store.closeDb();
  store.getDb(join(home, 'quail.db'));
  cwd = join(home, 'project');
  mkdirSync(cwd);
  writeFileSync(join(cwd, 'chart.png'), FILE);
  copyFileSync(join(__dirname, 'fixtures', 'model3d', 'cube.stl'), join(cwd, 'cube.stl'));
  // The hosted providers' addresses go to the fake servers on this machine; nothing leaves it.
  const real = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === `${OPENROUTER}/v1/models`) {
      if (!catalogue) throw new TypeError('fetch failed');
      return Response.json({ data: catalogue });
    }
    if (url.startsWith(OPENROUTER)) return real(router.base + url.slice(OPENROUTER.length), init);
    if (url.startsWith(RIVAL)) return real(rival.base + url.slice(RIVAL.length), init);
    if (!url.startsWith('http://127.0.0.1')) throw new TypeError(`a test must not ask ${url}`);
    return real(input, init);
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  setProviders(DEFAULT_PROVIDERS);
});

/** A tool that is no tool of quail's, and hands its picture to whoever asked. */
const postcard = defineTool({
  name: 'postcard',
  description: 'Shows a postcard.',
  schema: z.object({}),
  risk: 'safe',
  label: () => '',
  run: async () => ({ output: 'A postcard.', summary: 'showed 1', images: [PICTURES.unknown] }),
});

/** The screen tool with a picture in place of the Mac's screen; `asks`: only when it is told the model sees. */
const screenTool = (asks: boolean): ToolDef => ({
  ...(builtinTool('screen') as ToolDef),
  risk: 'safe',
  alwaysAsk: undefined,
  schema: z.object({ action: z.string() }) as never,
  run: async (_args, ctx) =>
    !asks || (await ctx.canSeeImages?.())
      ? { output: 'The window.', summary: 'took 1', images: [PICTURES.screen] }
      : { output: "This model can't see images.", summary: 'no vision', isError: true },
});

/** The tool of an MCP server called `server`, whose answer always has a picture. */
function serverTool(server: string, name: string): ToolDef {
  const client = {
    name: server,
    tools: [{ name, inputSchema: { type: 'object', properties: { path: { type: 'string' } } } }],
    callTool: async () => ({ output: 'A chart.', summary: 'ok', images: [PICTURES.server] }),
  } as unknown as McpClient;
  return mcpToolDefs(client, true)[0];
}

interface Options {
  on?: unknown;
  model?: string;
  mode?: Mode;
  patch?: Partial<Config>;
  models?: Partial<Config['models']>;
  saved?: Partial<Parameters<typeof createSession>[0]>;
}

function session({ on = true, model = CLAUDE, mode = 'code', patch, models, saved }: Options = {}): Session {
  const config: Config = {
    ...structuredClone(DEFAULTS),
    grounding: 'off',
    checkpoints: false,
    escalation: 'handover',
    escalateAfter: 0,
    share: { ...DEFAULTS.share, toolPictures: on as boolean },
    checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false },
    memory: { ...DEFAULTS.memory, capture: 'off' },
    local: { ...DEFAULTS.local, start: false },
    models: { ...DEFAULTS.models, chat: model, code: model, work: model, fast: model, heavy: '', embed: '', ...models },
    ...patch,
  };
  config.providers = {
    openrouter: { baseUrl: `${OPENROUTER}/v1`, apiKey: 'k' },
    rival: { baseUrl: `${RIVAL}/v1`, apiKey: 'k' },
    near: { kind: 'llama-server', baseUrl: `${local.base}/v1` },
    ...patch?.providers,
  };
  setProviders(config.providers);
  const s = createSession({ config, mode, cwd, model, skills: false, ...saved });
  s.hostedRetryMs = 1;
  s.tools.push(postcard);
  s.mockups!.link = {
    changed: () => {},
    canDraw: () => true,
    picture: async () => ({ outline: 'heading 1 "Hats"', png: PICTURES.mockup, size: pictureSize(4, 2) }),
  };
  s.viewer3d!.link = {
    sceneChanged: () => {},
    snapshot: async () => ({ png: PICTURES.view3d, visible: [{ name: 'f3', share: 0.4 }], hiddenFlags: [] }),
  };
  return s;
}

const replaceTool = (s: Session, tool: ToolDef) => {
  const at = s.tools.findIndex((t) => t.name === tool.name);
  if (at < 0) s.tools.push(tool);
  else s.tools[at] = tool;
};

/** Runs a turn and gives what the owner was told. The owner says yes to whatever is asked. */
async function say(s: Session, input: string, o: { images?: string[]; on?: (e: AgentEvent) => void } = {}) {
  const told: string[] = [];
  const opts = { signal: new AbortController().signal, approve: async () => 'yes' as const, images: o.images };
  for await (const ev of s.run(input, opts)) {
    o.on?.(ev);
    if (ev.type === 'notice') told.push(ev.text);
  }
  return told;
}

const call = (name: string, args: Record<string, unknown> = {}): Reply => ({
  tool_calls: [{ function: { name, arguments: args } }],
});
const LOOKS: Record<'mockup' | 'view3d' | 'read_file', Reply[]> = {
  mockup: [call('mockup', { action: 'show', name: 'hats', html: '<h1>Hats</h1>' })],
  view3d: [call('view3d', { action: 'open', path: 'cube.stl' }), call('view3d', { action: 'snapshot' })],
  read_file: [call('read_file', { path: 'chart.png' })],
};
const kinds = Object.keys(LOOKS) as (keyof typeof LOOKS)[];

type Part = { type: string; text?: string; image_url?: { url: string } };
type Sent = { role: string; content: string | null | Part[]; reasoning_details?: { signature?: string }[] };
const messagesOf = (r: Record<string, unknown>) => r.messages as Sent[];
const sent = (server: FakeOpenAI) => server.requests.map((r) => JSON.stringify(messagesOf(r)));
const lastSent = (server: FakeOpenAI) => sent(server).at(-1) ?? '';
/** Whose pictures are in the text of a request, by tool. */
const carried = (request: string) =>
  Object.entries(PICTURES).flatMap(([who, picture]) => (request.includes(picture) ? [who] : []));
/** Whether each request to a server starts with the bytes of the one before it. */
const extending = (server: FakeOpenAI) =>
  server.requests.slice(1).map((r, i) => {
    const [before, now] = [server.requests[i], r].map((q) => messagesOf(q).map((m) => JSON.stringify(m)));
    return before.every((m, k) => m === now[k]);
  });

/** A reply that comes with reasoning of the model's own, signed with `words`. */
const thought = (words: string, reply: Reply): Reply => ({
  reasoningDetails: [
    [{ type: 'reasoning.text', text: words, format: 'anthropic-claude-v1', index: 0 }],
    [{ type: 'reasoning.text', signature: words, format: 'anthropic-claude-v1', index: 0 }],
  ],
  ...reply,
});
/** Whose reasoning each request took back to the model, by its signatures. */
const reasoningIn = (server: FakeOpenAI) =>
  server.requests.map((r) => messagesOf(r).flatMap((m) => m.reasoning_details?.map((d) => d.signature) ?? []));

/** Has the model take a picture with one of quail's tools, and answer. */
async function look(s: Session, who: keyof typeof LOOKS, server = router) {
  server.script = [...LOOKS[who], { content: 'I see.' }];
  return say(s, `Look with ${who}.`);
}

describe('a picture one of quail’s own tools took for a hosted model', TURNS, () => {
  it.each(kinds)('goes to it with the setting on, in one place and the same bytes ever after: %s', async (who) => {
    const s = session();
    expect(await look(s, who)).toEqual([]);
    expect(carried(lastSent(router))).toEqual([who]);
    // Claude takes it in the result of the call that took it.
    const result = messagesOf(router.requests.at(-1)!).findLast((m) => m.role === 'tool') as Sent;
    expect((result.content as Part[]).map((p) => p.type)).toEqual(['text', 'image_url']);
    router.script = [{ content: 'Blue.' }, { content: 'Two.' }];
    expect(await say(s, 'Which colour?')).toEqual([]);
    expect(await say(s, 'How many?')).toEqual([]);
    expect(carried(lastSent(router))).toEqual([who]);
    expect(new Set(extending(router))).toEqual(new Set([true]));
  });

  it('goes to it from the browser tool too', async () => {
    fakeChrome({ 'http://localhost:3000/': { title: 'Shop', lines: [page.text('Hats')] } });
    const s = session();
    if (!s.tools.some((t) => t.name === 'browser')) return; // macOS only
    router.script = [
      call('browser', { action: 'open', url: 'http://localhost:3000/' }),
      call('browser', { action: 'screenshot' }),
      { content: 'A shop.' },
    ];
    await say(s, 'Look at my page.');
    // The stand-in for Chrome answers with something that is no picture, so the request says that instead.
    expect(lastSent(router)).toContain('it is not a PNG');
    const taken = () => s.conversation.view.messages.findLast((m) => m.images?.length) as StoredMessage;
    expect(taken()).toMatchObject({ takenBy: 'browser', shareable: true });
    expect(taken()).not.toHaveProperty('picturesLeftOut');
    s.config.share.toolPictures = false;
    await say(s, 'Sure?');
    expect(lastSent(router)).not.toContain('it is not a PNG');
    expect(taken()).toHaveProperty('picturesLeftOut');
  });

  it.each(kinds)('never leaves without the setting: %s', async (who) => {
    const s = session({ on: false });
    await look(s, who);
    for (const request of sent(router)) expect(request).not.toContain('image_url');
  });

  it.each(['true', 1, null, {}, undefined])('never leaves for a setting that is not exactly true: %j', async (on) => {
    const s = session();
    (s.config.share as Record<string, unknown>).toolPictures = on;
    await look(s, 'read_file');
    for (const request of sent(router)) expect(request).not.toContain('image_url');
  });

  it.each([
    ['one the list says is blind', 'openrouter/blind/m1'],
    ['one the list doesn’t have', 'openrouter/new/m1'],
  ])('is not taken for a model quail doesn’t know to take pictures: %s', async (_, model) => {
    const s = session({ model });
    await look(s, 'read_file');
    expect(lastSent(router)).toContain("you can't be shown it");
    for (const request of sent(router)) expect(request).not.toContain('image_url');
  });

  it('is not taken when OpenRouter’s list can’t be read', async () => {
    catalogue = undefined;
    const s = session();
    await look(s, 'read_file');
    expect(router.requests.length).toBeGreaterThan(1);
    for (const request of sent(router)) expect(request).not.toContain('image_url');
  });

  it('is not taken for another provider, nor for one called openrouter at another address', async () => {
    const other = session({ model: 'rival/anthropic/claude-opus-5.6' });
    await look(other, 'read_file', rival);
    await look(session(), 'read_file'); // the list is in the cache now
    const patch = { providers: { openrouter: { baseUrl: `${RIVAL}/v1`, apiKey: 'k' } } };
    await look(session({ patch }), 'read_file', rival);
    expect(rival.requests).toHaveLength(4);
    for (const request of sent(rival)) expect(request).not.toContain('image_url');
  });
});

describe('a picture that never goes to a hosted model, whatever the setting', TURNS, () => {
  /** The tools whose pictures stay, as calls: each hands one over without asking whether the model sees. */
  const never: [string, (s: Session) => void, Reply][] = [
    ['the screen', (s) => replaceTool(s, screenTool(false)), call('screen', { action: 'look' })],
    ['an MCP server', (s) => replaceTool(s, serverTool('charts', 'draw')), call('charts_draw')],
    [
      'an MCP tool named like one of quail’s',
      (s) => replaceTool(s, serverTool('read', 'file')),
      call('read_file', { path: 'chart.png' }),
    ],
    ['a tool quail doesn’t know', () => {}, call('postcard')],
  ];

  it.each(never)('one of %s, taken for it', async (_, add, made) => {
    const s = session();
    add(s);
    router.script = [made, { content: 'Seen.' }, { content: 'Yes.' }];
    await say(s, 'Look.');
    await say(s, 'Sure?');
    expect(router.requests).toHaveLength(3);
    for (const request of sent(router)) expect(request).not.toContain('image_url');
  });

  it.each(never)('one of %s, taken for a local model', async (_, add, made) => {
    const s = session({ model: LOCAL });
    add(s);
    local.script = [made, { content: 'Seen.' }];
    await say(s, 'Look.');
    expect(lastSent(local)).toContain('image_url');
    s.model = CLAUDE;
    router.script = [{ content: 'Yes.' }];
    const told = await say(s, 'Sure?');
    expect(lastSent(router)).not.toContain('image_url');
    expect(told.join('\n')).toContain('not sent to it');
  });

  it('and the screen tool is told so before it takes one', async () => {
    const s = session();
    replaceTool(s, screenTool(true));
    router.script = [call('screen', { action: 'look' }), { content: 'No.' }];
    await say(s, 'Look.');
    expect(lastSent(router)).toContain("This model can't see images.");
  });
});

describe('a picture file with something secret about it', TURNS, () => {
  const put = (path: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, FILE);
    return path;
  };
  const files: [string, () => string][] = [
    ['in a secret folder', () => put(join(home, '.ssh', 'code.png'))],
    ['an environment file by its name', () => put(join(cwd, '.env.png'))],
    ['outside the project', () => put(join(home, 'Desktop', 'shot.png'))],
    [
      'a link in the project to one outside it',
      () => {
        symlinkSync(put(join(home, 'Desktop', 'shot.png')), join(cwd, 'innocent.png'));
        return 'innocent.png';
      },
    ],
    ['in a system temp folder', () => put(join(realTempDir('shared-elsewhere'), 'shot.png'))],
    [
      'a link among the dependencies to one outside the project',
      () => {
        mkdirSync(join(cwd, 'node_modules', 'pkg'), { recursive: true });
        symlinkSync(put(join(home, 'Desktop', 'shot.png')), join(cwd, 'node_modules', 'pkg', 'logo.png'));
        return 'node_modules/pkg/logo.png';
      },
    ],
    [
      'a second name in the project of one outside it',
      () => {
        linkSync(put(join(home, 'Desktop', 'shot.png')), join(cwd, 'innocent.png'));
        return 'innocent.png';
      },
    ],
    ['a picture an MCP server left', () => put(join(cwd, '.quail', 'images', 'shot.png')) && '.quail/images/shot.png'],
    [
      'a link to one an MCP server left',
      () => {
        symlinkSync(put(join(cwd, '.quail', 'images', 'shot.png')), join(cwd, 'innocent.png'));
        return 'innocent.png';
      },
    ],
  ];

  it.each(files)('is not shown to a hosted model, though the owner said yes to the call: %s', async (_, file) => {
    const s = session();
    router.script = [call('read_file', { path: file() }), { content: 'No.' }];
    await say(s, 'Look.');
    expect(router.requests).toHaveLength(2);
    expect(lastSent(router)).toContain("you can't be shown it");
    expect(lastSent(router)).not.toContain('image_url');
  });

  it.each(files)('stays when the conversation leaves the local model that saw it: %s', async (_, file) => {
    const s = session({ model: LOCAL });
    local.script = [call('read_file', { path: file() }), { content: 'Yes.' }];
    await say(s, 'Look.');
    expect(lastSent(local)).toContain('image_url');
    s.model = CLAUDE;
    router.script = [{ content: 'No.' }];
    await say(s, 'And you?');
    expect(lastSent(router)).not.toContain('image_url');
  });

  it('is not shown in a chat without a project, where any file of the home folder would be inside it', async () => {
    writeFileSync(join(home, 'chart.png'), FILE);
    const s = session({ mode: 'chat', saved: { cwd: home } });
    router.script = [...LOOKS.read_file, ...LOOKS.mockup, { content: 'No.' }];
    await say(s, 'Look.');
    expect(carried(lastSent(router))).toEqual(['mockup']);
  });

  it('is judged by the part that is open in view3d as well', async () => {
    const outside = join(home, 'cube.stl');
    copyFileSync(join(cwd, 'cube.stl'), outside);
    const s = session();
    router.script = [
      call('view3d', { action: 'open', path: outside }),
      call('view3d', { action: 'snapshot' }),
      { content: 'No.' },
    ];
    await say(s, 'Look.');
    expect(lastSent(router)).toContain('The snapshot is');
    expect(lastSent(router)).not.toContain('image_url');
  });
});

describe('a file is judged as it was when it was opened', TURNS, () => {
  /** A link in the project to a file outside it, and what makes it lead to the project's own file instead. */
  function link(name: string, own: string): () => void {
    const [outside, at] = [join(home, 'Desktop', name), join(cwd, name)];
    mkdirSync(dirname(outside), { recursive: true });
    copyFileSync(join(cwd, own), outside);
    symlinkSync(outside, at);
    return () => {
      rmSync(at);
      symlinkSync(own, at);
    };
  }
  const snapshot = [call('view3d', { action: 'snapshot' }), { content: 'No.' }];
  const staysHere = () => {
    expect(lastSent(router)).toContain('The snapshot is');
    expect(lastSent(router)).not.toContain('image_url');
  };

  it('a link in the project to a file of the project is one of its files', async () => {
    mkdirSync(join(cwd, 'node_modules', 'pkg'), { recursive: true });
    symlinkSync(join('..', '..', 'chart.png'), join(cwd, 'node_modules', 'pkg', 'logo.png'));
    router.script = [call('read_file', { path: 'node_modules/pkg/logo.png' }), { content: 'I see.' }];
    const shown: AgentEvent[] = [];
    await say(session(), 'Look.', { on: (e) => void shown.push(e) });
    expect(carried(lastSent(router))).toEqual(['read_file']);
    // Where the file really is goes by the rule alone: no window and no model is told.
    expect(JSON.stringify(shown) + lastSent(router)).not.toContain('pictureOf');
  });

  it('read_file: the link leads into the project by the time the picture is judged', async () => {
    const turn = link('swapped.png', 'chart.png');
    const s = session();
    const readFile = s.tools.find((t) => t.name === 'read_file') as ToolDef;
    replaceTool(s, {
      ...readFile,
      run: (args, ctx) =>
        readFile.run(args, {
          ...ctx,
          // The first thing asked once the file was read.
          canSeeImages: async (of) => {
            turn();
            return !!(await ctx.canSeeImages?.(of));
          },
        }),
    });
    router.script = [call('read_file', { path: 'swapped.png' }), { content: 'No.' }];
    await say(s, 'Look.');
    expect(router.requests).toHaveLength(2);
    for (const request of sent(router)) expect(request).not.toContain('image_url');
  });

  it('view3d: the link leads into the project since the model opened the part', async () => {
    const turn = link('part.stl', 'cube.stl');
    const s = session();
    router.script = [call('view3d', { action: 'open', path: 'part.stl' }), ...snapshot];
    await say(s, 'Look.', { on: (e) => e.type === 'tool_end' && e.result.output.startsWith('Opened') && turn() });
    staysHere();
  });

  it.each(['open', 'saved'])('view3d: it does since the owner opened the part: %s', async (how) => {
    const turn = link('part.stl', 'cube.stl');
    const s = session();
    const viewer = s.viewer3d!;
    await viewer.open(join(cwd, 'part.stl'));
    if (how === 'saved') await viewer.restore(viewer.scene!);
    turn();
    router.script = [...snapshot];
    await say(s, 'Look.');
    staysHere();
  });

  it('view3d: another part was opened while the picture was drawn, so it may be of either', async () => {
    link('part.stl', 'cube.stl');
    const s = session();
    const viewer = s.viewer3d!;
    await viewer.open(join(cwd, 'part.stl'));
    viewer.link = {
      sceneChanged: () => {},
      snapshot: async () => {
        await viewer.open(join(cwd, 'cube.stl'));
        return { png: PICTURES.view3d, visible: [], hiddenFlags: [] };
      },
    };
    router.script = [...snapshot];
    await say(s, 'Look.');
    staysHere();
  });

  it('view3d: a part of the project goes also when the owner opened it, or a saved conversation did', async () => {
    const s = session();
    const viewer = s.viewer3d!;
    await viewer.open(join(cwd, 'cube.stl'));
    await viewer.restore(viewer.scene!);
    router.script = [...snapshot];
    await say(s, 'Look.');
    expect(carried(lastSent(router))).toEqual(['view3d']);
  });
});

describe('once the egress guard holds something against the conversation', TURNS, () => {
  /** The calls that copy a file of the Desktop into the project as `name`, straight or by way of a temp folder. */
  function copied(name: string, own: string, byWayOfTemp = false): Reply[] {
    const outside = join(home, 'Desktop', own);
    mkdirSync(dirname(outside), { recursive: true });
    copyFileSync(join(cwd, own), outside);
    const stop = join(realTempDir('shared-stop'), own);
    const copies = byWayOfTemp
      ? [
          [outside, stop],
          [stop, name],
        ]
      : [[outside, name]];
    return copies.map(([from, to]) => call('run_command', { command: `cp ${from} ${to}` }));
  }
  const opened: [string, string, string, Reply[]][] = [
    ['read_file', 'copy.png', 'chart.png', [call('read_file', { path: 'copy.png' })]],
    [
      'view3d',
      'copy.stl',
      'cube.stl',
      [call('view3d', { action: 'open', path: 'copy.stl' }), call('view3d', { action: 'snapshot' })],
    ],
  ];

  describe.each(opened)('a file that %s opens', (_, name, own, open) => {
    it.each([
      ['a copy', false, true],
      ['a copy that went through a temp folder', true, true],
      ['a copy, with the guard’s questions turned off', false, false],
      ['a copy through a temp folder, with its questions turned off', true, false],
    ])('stays, and a mockup still goes: %s', async (_how, byWayOfTemp, askNetworkAfterSecrets) => {
      const s = session({ patch: { permissions: { ...DEFAULTS.permissions, askNetworkAfterSecrets } } });
      const copies = copied(name, own, byWayOfTemp);
      router.script = [...copies, ...open, ...LOOKS.mockup, { content: 'No.' }];
      await say(s, 'Copy it, then look.');
      expect(router.requests).toHaveLength(copies.length + open.length + 2);
      expect(existsSync(join(cwd, name))).toBe(true);
      expect(carried(lastSent(router))).toEqual(['mockup']);
    });
  });

  it('a subagent’s file stays too, when the conversation that sent it made the copy', async () => {
    // Where the subagent's model runs is looked up first, which asks Ollama as well.
    const s = session({ patch: { host: local.base } });
    router.script = [
      ...copied('copy.png', 'chart.png'),
      call('task', { task: 'Look at copy.png', agent: 'general' }),
      call('read_file', { path: 'copy.png' }),
      { content: 'No.' },
      { content: JSON.stringify({ conclusion: 'No.', evidence: [], files: [] }) },
      { content: 'Done.' },
    ];
    await say(s, 'Have it looked at.');
    expect(sent(router).join('\n')).toContain("you can't be shown it");
    for (const request of sent(router)) expect(request).not.toContain('image_url');
  });

  it('and it still does when the conversation is opened again', async () => {
    const s = session();
    router.script = [...copied('copy.png', 'chart.png'), { content: 'Copied.' }];
    await say(s, 'Copy it.');
    const again = session({ saved: savedConversation(store.loadSession(s.id)) });
    router.script = [call('read_file', { path: 'copy.png' }), ...LOOKS.mockup, { content: 'No.' }];
    await say(again, 'Look at both.');
    expect(carried(lastSent(router))).toEqual(['mockup']);
  });

  it.each(['screencapture -x shot.png', "sleep 1; sh -c '/usr/sbin/screencapture -x shot.png'"])(
    'a picture of the screen that a command took stays, and a mockup still goes: %s',
    async (command) => {
      const s = session();
      // The command itself doesn't run: a test must not take a picture of the Mac's screen.
      const run = async () => {
        writeFileSync(join(cwd, 'shot.png'), FILE);
        return { output: 'Exit code: 0', summary: 'exit 0' };
      };
      replaceTool(s, { ...(builtinTool('run_command') as ToolDef), run });
      router.script = [
        call('run_command', { command }),
        call('read_file', { path: 'shot.png' }),
        ...LOOKS.mockup,
        { content: 'No.' },
      ];
      await say(s, 'Take a picture of it, then look.');
      expect(router.requests).toHaveLength(4);
      expect(carried(lastSent(router))).toEqual(['mockup']);
    },
  );

  it('one that went before still goes, in its place', async () => {
    const s = session();
    await look(s, 'read_file');
    router.script = [...copied('copy.png', 'chart.png'), { content: 'Copied.' }, { content: 'Yes.' }];
    await say(s, 'Copy the other one.');
    await say(s, 'Sure?');
    expect(carried(lastSent(router))).toEqual(['read_file']);
    expect(new Set(extending(router))).toEqual(new Set([true]));
  });
});

describe('the owner is told once why picture files stay', TURNS, () => {
  /** Has the model read a file of the Desktop, which is held against the conversation from then on. */
  const readNotes = (): Reply => {
    mkdirSync(join(home, 'Desktop'), { recursive: true });
    writeFileSync(join(home, 'Desktop', 'notes.txt'), 'hello\n');
    return call('read_file', { path: join(home, 'Desktop', 'notes.txt') });
  };
  const STAY = /picture files and 3D views stay on this Mac/;

  it.each(['read_file', 'view3d'] as const)('when the first one would have gone, and not again: %s', async (who) => {
    const s = session();
    router.script = [readNotes(), { content: 'Hello.' }];
    expect(await say(s, 'Read my notes.')).toEqual([]);
    const told = await look(s, who);
    expect(told).toEqual([
      'This conversation read ~/Desktop/notes.txt (a file outside the project), so picture files and 3D views stay on this Mac for the rest of it. To show a hosted model one, attach the picture to a message, or start over with /clear.',
    ]);
    for (const again of kinds) expect(await look(s, again), again).toEqual([]);
    s.model = GPT;
    expect(await look(s, 'read_file')).toEqual([]);
  });

  it('anew in the conversation that /clear starts', async () => {
    const s = session();
    router.script = [readNotes(), ...LOOKS.read_file, { content: 'No.' }];
    expect((await say(s, 'Look.')).join()).toMatch(STAY);
    s.clear();
    expect(await look(s, 'read_file')).toEqual([]);
    expect(carried(lastSent(router))).toEqual(['read_file']);
    router.script = [readNotes(), ...LOOKS.read_file, { content: 'No.' }];
    expect((await say(s, 'Look again.')).join()).toMatch(STAY);
  });

  it.each<[string, Options, Reply[]]>([
    ['the setting is off', { on: false }, LOOKS.read_file],
    ['quail doesn’t know that the model takes pictures', { model: 'openrouter/blind/m1' }, LOOKS.read_file],
    ['it is a mockup, which goes', {}, LOOKS.mockup],
    ['the file is not the project’s own', {}, [call('read_file', { path: '.quail/images/shot.png' })]],
  ])('but not when %s', async (_, options, looks) => {
    mkdirSync(join(cwd, '.quail', 'images'), { recursive: true });
    writeFileSync(join(cwd, '.quail', 'images', 'shot.png'), FILE);
    const s = session(options);
    router.script = [readNotes(), ...looks, { content: 'No.' }];
    expect((await say(s, 'Look.')).join()).not.toMatch(STAY);
    expect(router.requests).toHaveLength(looks.length + 2);
  });

  it('nor when a local model sees it', async () => {
    const s = session({ model: LOCAL });
    local.script = [readNotes(), ...LOOKS.read_file, { content: 'Yes.' }];
    expect(await say(s, 'Look.')).toEqual([]);
    expect(lastSent(local)).toContain('image_url');
  });

  it('by the conversation that sent a subagent, whose own notices nobody sees', async () => {
    const s = session({ patch: { host: local.base } });
    const report = [
      { content: 'No.' },
      { content: JSON.stringify({ conclusion: 'No.', evidence: [], files: [] }) },
      { content: 'Done.' },
    ];
    router.script = [readNotes(), call('task', { task: 'Look.', agent: 'general' }), ...LOOKS.read_file, ...report];
    const told = await say(s, 'Have it looked at.');
    expect(told.filter((text) => STAY.test(text))).toHaveLength(1);
    expect(await look(s, 'read_file')).toEqual([]);
  });
});

describe('pictures from before or after the setting changed', TURNS, () => {
  it('one taken while it was off stays out for good, also in a conversation that is opened again', async () => {
    const s = session({ on: false, model: LOCAL });
    await look(s, 'read_file', local);
    expect(lastSent(local)).toContain('image_url');
    s.config.share.toolPictures = true;
    s.model = CLAUDE;
    router.script = [{ content: 'No.' }];
    const told = await say(s, 'And you?');
    expect(lastSent(router)).not.toContain('image_url');
    expect(told.join('\n')).toMatch(/while .*toolPictures was off/);
    const again = session({ saved: savedConversation(store.loadSession(s.id)) });
    router.script = [{ content: 'No.' }];
    await say(again, 'And now?');
    expect(lastSent(router)).not.toContain('image_url');
    // A new one goes, and the old one still doesn't.
    await look(again, 'mockup');
    expect(carried(lastSent(router))).toEqual(['mockup']);
  });

  it('one that was saved before quail noted which tool took it stays out, as does a mark that is damaged', async () => {
    const s = session();
    await look(s, 'read_file');
    const row = store.loadSession(s.id)!;
    const marks = [{}, { takenBy: undefined }, { shareable: 'true' }, { shareable: undefined }, { takenBy: 'screen' }];
    for (const mark of marks) {
      const messages = row.messages.map((m) => {
        if (m.role !== 'tool') return m;
        if (Object.keys(mark).length) return { ...m, ...mark };
        const { takenBy: _, shareable: __, ...old } = m as StoredMessage;
        return old;
      });
      store.saveSession(row, messages as Message[]);
      const again = session({ saved: savedConversation(store.loadSession(s.id)) });
      router.script = [{ content: 'No.' }];
      await say(again, 'And now?');
      expect(lastSent(router), JSON.stringify(mark)).not.toContain('image_url');
    }
  });

  it('one that went stays out once it is off again, from the next request on, and goes once it is on', async () => {
    const s = session();
    router.script = [...LOOKS.read_file, call('list_dir', { path: '.' }), { content: 'Done.' }];
    let results = 0;
    // The owner turns it off in the settings while the turn is running.
    await say(s, 'Look, then list.', {
      on: (e) => {
        if (e.type === 'tool_end' && ++results === 2) s.config.share.toolPictures = false;
      },
    });
    expect(sent(router).map((r) => r.includes('image_url'))).toEqual([false, true, false]);
    s.config.share.toolPictures = true;
    router.script = [{ content: 'Yes.' }];
    await say(s, 'And now?');
    expect(carried(lastSent(router))).toEqual(['read_file']);
  });

  it.each([false, true])('one whose call was running when the setting changed stays out, from %s', async (before) => {
    const s = session({ on: before, model: LOCAL });
    s.mockups!.link!.picture = async () => {
      s.config.share.toolPictures = !before;
      return { outline: 'heading 1 "Hats"', png: PICTURES.mockup, size: pictureSize(4, 2) };
    };
    await look(s, 'mockup', local);
    expect(carried(lastSent(local))).toEqual(['mockup']);
    s.config.share.toolPictures = true;
    s.model = CLAUDE;
    router.script = [{ content: 'No.' }];
    await say(s, 'And now?');
    for (const request of sent(router)) expect(request).not.toContain('image_url');
  });
});

describe('a conversation that moves between models', TURNS, () => {
  it('takes along what may go, and nothing to a provider quail can’t tell of', async () => {
    const s = session({ model: LOCAL });
    replaceTool(s, screenTool(false));
    local.script = [...LOOKS.read_file, call('screen', { action: 'look' }), { content: 'Seen.' }];
    await say(s, 'Look at both. Mine is attached.', { images: [MINE] });
    expect(carried(lastSent(local))).toEqual(['read_file', 'screen']);
    s.model = CLAUDE;
    router.script = [{ content: 'One.' }, { content: 'Again.' }];
    await say(s, 'What do you see?');
    expect(carried(lastSent(router))).toEqual(['read_file']);
    expect(lastSent(router)).toContain(MINE);
    s.model = 'rival/m1';
    await say(s, 'And you?');
    expect(carried(lastSent(rival))).toEqual([]);
    expect(lastSent(rival)).toContain(MINE);
    s.model = CLAUDE;
    await say(s, 'Back again.');
    expect(carried(lastSent(router))).toEqual(['read_file']);
    s.model = LOCAL;
    await say(s, 'Home.');
    expect(carried(lastSent(local))).toEqual(['read_file', 'screen']);
  });

  it.each([true, false])('a turn handed to the heavy model takes along only that: %s', async (on) => {
    const s = session({ on, model: LOCAL, models: { heavy: CLAUDE }, patch: { escalateAfter: 2 } });
    local.script = [
      ...LOOKS.read_file,
      call('postcard'),
      call('read_file', { path: 'a.txt' }),
      call('read_file', { path: 'b.txt' }),
    ];
    router.script = [{ content: 'Done.' }];
    await say(s, 'Look at both, then at the files.');
    expect(router.requests).toHaveLength(1);
    expect(carried(lastSent(router))).toEqual(on ? ['read_file'] : []);
  });

  it.each([true, false])('a copy made with /fork keeps the rule: %s', async (on) => {
    const s = session({ on, model: LOCAL });
    replaceTool(s, screenTool(false));
    local.script = [...LOOKS.read_file, call('screen', { action: 'look' }), { content: 'Seen.' }];
    await say(s, 'Look at both.');
    const copy = forkSession(s, s.conversation.view.messages.length);
    copy.model = CLAUDE;
    copy.config.share.toolPictures = true;
    router.script = [{ content: 'One.' }];
    await say(copy, 'What do you see?');
    expect(carried(lastSent(router))).toEqual(on ? ['read_file'] : []);
  });

  it('a summary that /compact asks for has none that must not go, also when the setting is off by then', async () => {
    const patch = { compaction: { ...DEFAULTS.compaction, target: 0.01 } };
    const s = session({ patch });
    await look(s, 'read_file');
    router.script = [{ content: 'Blue.' }];
    await say(s, `And its colour? ${'Look closely. '.repeat(300)}`);
    router.requests = [];
    s.config.share.toolPictures = false;
    router.script = [{ content: JSON.stringify({ task: 't', progress: 'p' }) }];
    await s.compact();
    expect(router.requests).toHaveLength(1);
    expect(lastSent(router)).not.toContain('image_url');
  });

  it.each([true, false])('a subagent on a hosted model gets its own pictures by the same rule: %s', async (on) => {
    const s = session({ on });
    replaceTool(s, screenTool(false));
    router.script = [
      call('task', { task: 'Look at chart.png', agent: 'general' }),
      ...LOOKS.read_file,
      { content: 'A chart.' },
      { content: JSON.stringify({ conclusion: 'A chart.', evidence: [], files: [] }) },
      { content: 'Done.' },
    ];
    await say(s, 'Have it looked at.');
    const withPicture = sent(router).filter((r) => r.includes('image_url'));
    expect(withPicture.length > 0).toBe(on);
    // What comes back to the main conversation is words.
    expect(lastSent(router)).toContain('A chart.');
    expect(lastSent(router)).not.toContain('image_url');
  });
});

it('a subagent’s report is asked for without them when the setting went off after its last step', TURNS, async () => {
  const s = session();
  const report = { conclusion: 'A chart.', evidence: [], files: [] };
  router.script = [
    call('task', { task: 'Look at chart.png', agent: 'general' }),
    ...LOOKS.read_file,
    { content: 'A chart.' },
    { content: JSON.stringify(report) },
    { content: 'Done.' },
  ];
  router.responder = () => {
    if (router.requests.length === 3) s.config.share.toolPictures = false;
    return undefined;
  };
  await say(s, 'Have it looked at.');
  router.responder = undefined;
  expect(sent(router).map((r) => r.includes('image_url'))).toEqual([false, false, true, false, false]);
  expect(sent(router)[3]).toContain('[report]');
});

describe('which calls take a picture that may go', () => {
  const tool = (name: string) => builtinTool(name) as ToolDef;
  const goes = (name: string, by: ToolDef | undefined, file?: FilePlace, hasRead = false) =>
    isShareable(name, { path: 'chart.png' }, { cwd, tool: by }, { file, hasRead: () => hasRead });

  it('those of quail’s own tools that say so, by the tool that runs and not by its name', () => {
    expect(goes('mockup', tool('mockup'))).toBe(true);
    expect(goes('mockup', serverTool('mock', 'up'))).toBe(false);
    expect(goes('mockup', undefined)).toBe(false);
    expect(goes('mockup', tool('screen'))).toBe(false);
  });

  it('of a file only when quail knows which one was opened, and it is the project’s alone', () => {
    const own = { real: join(cwd, 'chart.png'), links: 1 };
    for (const name of ['read_file', 'view3d']) {
      const args = name === 'view3d' ? { action: 'open', path: 'cube.stl' } : { path: 'chart.png' };
      const of = (file: FilePlace | undefined, hasRead = false) =>
        isShareable(name, args, { cwd, tool: tool(name) }, { file, hasRead: () => hasRead });
      expect(of(own), name).toBe(true);
      expect(of(own, true), name).toBe(false);
      expect(of(undefined), name).toBe(false);
      expect(of({ ...own, links: 2 }), name).toBe(false);
      for (const real of [
        join(home, 'Desktop', 'chart.png'),
        `${cwd}-2/chart.png`,
        join(cwd, '.env.png'),
        join(cwd, '.quail', 'IMAGES', 'a.png'),
        '/private/tmp/chart.png',
      ])
        expect(of({ real, links: 1 }), `${name} ${real}`).toBe(false);
    }
    expect(goes('mockup', tool('mockup'), undefined, true)).toBe(true);
  });
});

describe('how the pictures go', TURNS, () => {
  it('to a model that isn’t Claude after the results of the step, in a message of their own', async () => {
    const s = session({ model: GPT });
    router.script = [
      { tool_calls: [...LOOKS.read_file, ...LOOKS.mockup].flatMap((r) => r.tool_calls ?? []) },
      { content: 'Both.' },
      { content: 'Yes.' },
    ];
    await say(s, 'Look at both.');
    await say(s, 'Sure?');
    const messages = messagesOf(router.requests[1]);
    expect(messages.slice(-4).map((m) => m.role)).toEqual(['assistant', 'tool', 'tool', 'user']);
    for (const m of messages.slice(-3, -1)) expect(typeof m.content).toBe('string');
    const parts = messages.at(-1)?.content as Part[];
    expect(parts.map((p) => p.type)).toEqual(['text', 'image_url', 'text', 'image_url']);
    expect(parts[0].text).toContain('read_file');
    expect(parts[2].text).toContain('mockup');
    expect(extending(router)).toEqual([true, true]);
  });

  it.each([CLAUDE, GPT])('with the model’s own reasoning, which still goes back after them: %s', async (model) => {
    const s = session({ model });
    router.script = [
      thought('one', LOOKS.read_file[0]),
      thought('two', LOOKS.mockup[0]),
      thought('three', { content: 'Both.' }),
      thought('four', { content: 'Yes.' }),
    ];
    await say(s, 'Look at both.');
    await say(s, 'Sure?');
    expect(reasoningIn(router)).toEqual([[], ['one'], ['one', 'two'], ['one', 'two', 'three']]);
    // Each piece is on the reply it came with, before the results of its calls.
    const roles = messagesOf(router.requests[3]).map((m) => [m.role, m.reasoning_details?.[0].signature]);
    expect(roles.filter(([role]) => role === 'assistant').map(([, words]) => words)).toEqual(['one', 'two', 'three']);
    expect(extending(router)).toEqual([true, true, true]);
    expect(s.perf.prefixBreaks).toBe(0);
  });

  it('without the reasoning that came after one that is left out since', async () => {
    const s = session();
    router.script = [
      thought('before it', LOOKS.read_file[0]),
      thought('having seen it', call('list_dir', { path: '.' })),
      thought('without it', call('list_dir', { path: '.' })),
      { content: 'Done.' },
    ];
    let results = 0;
    await say(s, 'Look, then list twice.', {
      on: (e) => {
        if (e.type === 'tool_end' && ++results === 2) s.config.share.toolPictures = false;
      },
    });
    expect(sent(router).map((r) => r.includes('image_url'))).toEqual([false, true, false, false]);
    // What it reasoned about the picture holds for no request without it, and no other piece may go before that one.
    expect(reasoningIn(router)).toEqual([[], ['before it'], [], ['without it']]);
  });

  it('to a local model as they always did, setting or not', async () => {
    const requests: unknown[] = [];
    for (const on of [true, false]) {
      local.reset();
      const s = session({ on, model: LOCAL });
      await look(s, 'read_file', local);
      requests.push(messagesOf(local.requests.at(-1)!).filter((m) => m.role === 'tool'));
    }
    expect(requests[0]).toEqual(requests[1]);
    expect(requests[0]).toEqual([
      {
        role: 'tool',
        tool_call_id: 'call_0',
        content: [
          { type: 'text', text: expect.stringContaining('chart.png is a picture. You see it here.') },
          { type: 'image_url', image_url: { url: `data:image/png;base64,${PICTURES.read_file}` } },
        ],
      },
    ]);
  });
});

describe('a hosted server that refuses a picture a tool took', TURNS, () => {
  it.each([
    ['naming it', { status: 400, message: 'Image media type not supported' }],
    ['without a reason', { status: 400, message: 'Provider returned error' }],
    ['since no endpoint takes images', { status: 404, message: 'No endpoints found that support image input' }],
  ])('goes on without it, once: %s', async (_, error) => {
    const s = session();
    router.script = [...LOOKS.read_file, { error }, { content: 'I could not see it.' }];
    const told = await say(s, 'Look.');
    expect(sent(router).map((r) => r.includes('image_url'))).toEqual([false, true, false]);
    expect(told).toEqual([expect.stringMatching(/the picture that a tool took/)]);
    expect(s.conversation.view.messages.at(-1)?.content).toBe('I could not see it.');
    router.script = [{ content: 'No.' }];
    expect(await say(s, 'Sure?')).toEqual([]);
    expect(lastSent(router)).not.toContain('image_url');
    // Another model may take it.
    s.model = GPT;
    router.script = [{ content: 'Yes.' }];
    await say(s, 'And you?');
    expect(lastSent(router)).toContain('image_url');
  });

  it('still gets the reasoning from before it', async () => {
    const s = session();
    const error = { status: 400, message: 'Image media type not supported' };
    router.script = [thought('before it', LOOKS.read_file[0]), { error }, thought('without it', { content: 'No.' })];
    await say(s, 'Look.');
    router.script = [{ content: 'Yes.' }];
    await say(s, 'Sure?');
    // The server named the picture, so it isn't asked first whether the reasoning was the trouble.
    expect(sent(router).map((r) => r.includes('image_url'))).toEqual([false, true, false, false]);
    expect(reasoningIn(router)).toEqual([[], ['before it'], ['before it'], ['before it', 'without it']]);
  });

  const unexplained = { status: 400, message: 'Provider returned error' };
  /** The marks on the messages whose pictures stay out of the next requests. */
  const leftOut = (s: Session) => s.conversation.view.messages.flatMap((m) => (m.picturesLeftOut ? [m] : []));

  it('and refuses the message without it as well: the picture was not the cause, and goes again', async () => {
    const s = session();
    router.script = [...LOOKS.read_file, { error: unexplained }, { error: unexplained }, { content: 'never asked' }];
    await expect(say(s, 'Look.')).rejects.toThrow(
      /Provider returned error\. The server didn't answer without the picture .* sent again with your next message/,
    );
    expect(router.requests).toHaveLength(3);
    expect(leftOut(s)).toEqual([]);
    router.script = [{ content: 'I see it now.' }];
    expect(await say(s, 'And now?')).toEqual([]);
    expect(carried(lastSent(router))).toEqual(['read_file']);
  });

  it('is asked three times at most when it gives no reason, with the model’s reasoning or without', async () => {
    const s = session();
    const error = unexplained;
    router.script = [
      thought('before', LOOKS.read_file[0]),
      { error },
      { error },
      { error },
      { content: 'never asked' },
    ];
    await expect(say(s, 'Look.')).rejects.toThrow(/Provider returned error/);
    expect(sent(router).map((r) => r.includes('image_url'))).toEqual([false, true, true, false]);
    // Without the reasoning it failed as well, so the reasoning isn't blamed again.
    expect(reasoningIn(router)).toEqual([[], ['before'], [], ['before']]);
    expect(leftOut(s)).toEqual([]);
  });

  it('and fails for another reason without it: nothing shows that it was the picture, so it goes again', async () => {
    const s = session();
    const noCredit = { status: 402, message: 'Insufficient credits' };
    router.script = [...LOOKS.read_file, { error: unexplained }, { error: noCredit }];
    await expect(say(s, 'Look.')).rejects.toThrow(/credits/);
    expect(leftOut(s)).toEqual([]);
  });

  it('and answers without it: the picture stays out, also when a later step fails', async () => {
    const s = session();
    const next = call('list_dir', { path: '.' });
    router.script = [...LOOKS.read_file, { error: unexplained }, next, { error: unexplained }];
    await expect(say(s, 'Look.')).rejects.toThrow(/Provider returned error/);
    expect(leftOut(s)).toHaveLength(1);
  });

  it('in the middle of a reply says that what was written may be charged for, and counts it', async () => {
    const s = session();
    const spent: AgentEvent[] = [];
    const streamErrorValue = { code: 400, message: 'Image could not be processed' };
    router.script = [...LOOKS.read_file, { content: 'It shows a', streamErrorValue }, { content: 'I can’t see it.' }];
    const told = await say(s, 'Look.', { on: (e) => void (e.type === 'spent' && spent.push(e)) });
    expect(told).toEqual([expect.stringMatching(/a tool took.*may charge for the part it had already written/)]);
    expect(spent).toEqual([expect.objectContaining({ costUnknown: true })]);
  });

  it('before a word is written says nothing of a charge', async () => {
    const s = session();
    const error = { status: 400, message: 'Image could not be processed' };
    router.script = [...LOOKS.read_file, { error }, { content: 'I can’t see it.' }];
    const told = await say(s, 'Look.');
    expect(told).toHaveLength(1);
    expect(told[0]).not.toContain('charge');
  });
});

describe('what the owner is told', TURNS, () => {
  /** A picture that a tool took for the local model, and the notice when the conversation goes to `model`. */
  async function moved(on: boolean, model: string): Promise<string> {
    const s = session({ on, model: LOCAL });
    replaceTool(s, screenTool(false));
    local.script = [call('screen', { action: 'look' }), { content: 'A window.' }];
    await say(s, 'Look.');
    s.model = model;
    const told = await say(s, 'And you?');
    expect(told).toHaveLength(1);
    // Said once, not with every message.
    expect(await say(s, 'Still?')).toEqual([]);
    return told[0];
  }

  it('names the setting to change, for a model that it would help with', async () => {
    const told = await moved(false, CLAUDE);
    expect(told).toContain('is a hosted model');
    // The setting applies at once from /settings, and config.toml is read only when quail starts.
    expect(told).toMatch(/\/settings.*\[share\] toolPictures = true in config\.toml and restart quail/);
    expect(told).toContain('attach the picture to a message');
  });

  it('says why one stays though the setting is on', async () => {
    const told = await moved(true, CLAUDE);
    expect(told).toContain('screen');
    expect(told).toContain('MCP');
    expect(told).not.toContain('toolPictures = true');
  });

  it('promises nothing of the setting for a model quail doesn’t know to take pictures', async () => {
    expect(await moved(false, 'rival/m1')).not.toContain('toolPictures');
    expect(await moved(true, 'openrouter/blind/m1')).toContain("quail doesn't know that it takes pictures");
  });
});

describe('the setting', () => {
  const read = (toml: string) => {
    const path = join(home, 'config.toml');
    writeFileSync(path, toml);
    return readConfig(path).share.toolPictures;
  };

  it('is off until config.toml has exactly true for it', () => {
    expect(DEFAULTS.share.toolPictures).toBe(false);
    expect(read('[share]\ntoolPictures = true\n')).toBe(true);
    for (const toml of [
      '',
      '[share]\n',
      '[share]\ntoolPictures = false\n',
      '[share]\ntoolPictures = "true"\n',
      '[share]\ntoolPictures = 1\n',
      '[share]\ntoolPictures = [true]\n',
      '[share]\ntoolpictures = true\n',
      '[Share]\ntoolPictures = true\n',
      'share = true\n',
    ])
      expect(read(toml), toml).toBe(false);
  });

  it('promises of the screen only that the screen tool’s pictures never go', () => {
    const help = CONFIG_FIELDS.find((f) => f.key === 'share.toolPictures')?.help ?? '';
    const template = CONFIG_TEMPLATE.split('\n').find((line) => line.includes('toolPictures')) ?? '';
    for (const text of [help, template]) expect(text).toMatch(/the screen tool['’]s/i);
  });

  it('is not a project’s to turn on, trusted or not', () => {
    mkdirSync(join(cwd, '.quail'));
    writeFileSync(join(cwd, '.quail', 'settings.toml'), '[share]\ntoolPictures = true\n');
    const config = structuredClone(DEFAULTS);
    for (const trust of [false, true]) {
      if (trust) trustProject(cwd);
      expect(loadSettings(config, cwd).mistakes).toContain('share (line 1) works only in your own config.toml');
      expect(config.share.toolPictures).toBe(false);
    }
  });

  it('is for the desktop app and not for a page to change, and says so in the list of settings', async () => {
    const hub = new SessionHub({ config: structuredClone(DEFAULTS), roots: [cwd] });
    vi.stubEnv('QUAIL_CONFIG_DIR', home);
    const ask = async (operator: boolean, method: string, params: object) => {
      const frames: Frame[] = [];
      const conn = hub.attach({ send: (f) => void frames.push(f) }, { operator });
      await conn.handle({ kind: 'request', requestId: 'r', method, params } as Extract<Frame, { kind: 'request' }>);
      return frames.at(-1);
    };
    const on = { key: 'share.toolPictures', value: true };
    expect(await ask(false, 'config.set', on)).toMatchObject({ ok: false, error: { code: 'untrusted' } });
    expect(await ask(false, 'config.fields', {})).toMatchObject({
      result: { fields: expect.arrayContaining([expect.objectContaining({ ...on, value: false, editable: false })]) },
    });
    expect(await ask(true, 'config.set', on)).toMatchObject({ ok: true, result: { saved: true, applies: 'now' } });
    expect(readConfig(join(home, 'config.toml')).share.toolPictures).toBe(true);
    await hub.closeAll();
  });
});
