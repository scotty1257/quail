import { copyFileSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Message } from 'ollama';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { StoredMessage } from '../src/agent/request';
import type { AgentEvent, Session } from '../src/agent/session';
import { isShareable } from '../src/agent/sharedpicture';
import { systemProxy } from '../src/browser/proxy';
import { recordFile } from '../src/browser/signedin';
import { type Config, DEFAULTS, type Mode, readConfig } from '../src/config';
import { openedPicture } from '../src/documents/picture';
import { SessionHub } from '../src/engine/hub';
import type { Frame } from '../src/engine/protocol/frames';
import { forkSession, savedConversation } from '../src/interaction/lifecycle';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import type { McpClient } from '../src/mcp/client';
import { mcpToolDefs } from '../src/mcp/tools';
import { pictureSize } from '../src/mockup/picture';
import { createSession } from '../src/modes';
import { browserDir } from '../src/paths';
import { loadSettings, trustProject } from '../src/settings';
import * as store from '../src/store/db';
import { systemNet } from '../src/tools/netguard';
import { builtinTool, defineTool, type ToolDef } from '../src/tools/registry';
import { type FakeChrome, fakeChrome, page } from './fake-chrome';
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
  browser: png(4, 8).toString('base64'),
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

describe.runIf(process.platform === 'darwin')('a picture of a web page', TURNS, () => {
  const [SHOP, NEWS, FRAMED] = [
    'https://shop.example.com/',
    'https://news.example.org/',
    'https://framed.example.net/',
  ];
  const MADE = 'blob:null/1234';
  const open = (url: string) => call('browser', { action: 'open', url });
  const shot = call('browser', { action: 'screenshot' });
  let chrome: FakeChrome;
  let s: Session;

  beforeEach(() => {
    vi.spyOn(systemProxy, 'settings').mockResolvedValue('');
    vi.spyOn(systemNet, 'resolve').mockResolvedValue(['93.184.216.34']);
    const picture = PICTURES.browser;
    chrome = fakeChrome({
      [SHOP]: { lines: [page.button(1, 'Sign in'), page.password(2)], picture },
      [NEWS]: { lines: [page.text('News')], cookies: ['.example.org'], picture },
      [FRAMED]: { lines: [page.text('Shops'), page.frame(1)], frames: [{ id: 1, url: SHOP }], picture },
      [MADE]: { lines: [page.text('Balance: 12')], picture },
    });
  });
  afterEach(async () => {
    await s.browser?.forget();
    vi.restoreAllMocks();
  });

  /** The owner signs in to the shop by hand. */
  const signIn = async () => {
    router.script = [open(SHOP), { content: 'Sign in there.' }];
    await say(s, 'Open the shop.');
    await chrome.byHand(1);
  };
  /** Has the model take a picture of a page. */
  const picture = (url: string, server = router) => {
    server.script = [open(url), shot, { content: 'I see.' }];
    return say(s, 'Look at the page.');
  };
  const goOn = async (server = router) => {
    server.script = [{ content: 'Yes.' }];
    return say(s, 'Sure?');
  };
  const pictureTaken = () => s.conversation.view.messages.findLast((m) => m.images?.length) as StoredMessage;

  it('goes to a hosted model when the owner isn’t signed in there, also once they are elsewhere', async () => {
    s = session();
    await signIn();
    expect(await picture(NEWS)).toEqual([]);
    expect(carried(lastSent(router))).toEqual(['browser']);
    await goOn();
    expect(carried(lastSent(router))).toEqual(['browser']);
  });

  it.each([
    ['of the site itself', SHOP],
    ['of a page with the site in a frame', FRAMED],
  ])('never goes to one when they may be: %s', async (_, url) => {
    s = session();
    await signIn();
    const told = await picture(url);
    expect(pictureTaken()).toMatchObject({ takenBy: 'browser', images: [PICTURES.browser] });
    expect(pictureTaken()).not.toHaveProperty('shareable');
    expect(told.join('\n')).toContain('of web pages where you may be signed in');
    await goOn();
    // The owner signs out, and nothing is left of it in the browser either.
    await s.browser?.forget();
    rmSync(browserDir(), { recursive: true });
    await goOn();
    const again = session({ saved: savedConversation(store.loadSession(s.id)) });
    router.script = [{ content: 'Yes.' }];
    await say(again, 'And now?');
    expect(router.requests).toHaveLength(8);
    for (const request of sent(router)) expect(request).not.toContain('image_url');
  });

  it('never goes to one when a local model took it', async () => {
    s = session({ model: LOCAL });
    local.script = [open(SHOP), { content: 'Sign in there.' }];
    await say(s, 'Open the shop.');
    await chrome.byHand(1);
    await picture(SHOP, local);
    expect(carried(lastSent(local))).toEqual(['browser']);
    s.model = CLAUDE;
    await goOn();
    expect(lastSent(router)).not.toContain('image_url');
  });

  it('never goes to one when the record of sign-ins is lost and the site has a cookie from before', async () => {
    s = session();
    router.script = [open(NEWS), { content: 'News.' }];
    await say(s, 'Open the news.');
    await s.browser?.forget();
    rmSync(recordFile(browserDir()));
    await picture(NEWS);
    expect(pictureTaken().content).toContain(NEWS);
    await goOn();
    for (const request of sent(router)) expect(request).not.toContain('image_url');
  });

  it('never goes to one when the page names no site', async () => {
    s = session();
    router.script = [open(NEWS), { content: 'News.' }];
    await say(s, 'Open the news.');
    await chrome.does({ shows: MADE });
    router.script = [shot, { content: 'I see.' }];
    await say(s, 'Look.');
    expect(pictureTaken().content).toContain(MADE);
    await goOn();
    for (const request of sent(router)) expect(request).not.toContain('image_url');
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
  const at = () => ({ cwd });

  it('those of quail’s own tools that say so, by the tool that runs and not by its name', () => {
    const tool = (name: string) => builtinTool(name) as ToolDef;
    expect(isShareable('mockup', {}, { ...at(), tool: tool('mockup') })).toBe(true);
    expect(isShareable('mockup', {}, { ...at(), tool: serverTool('mock', 'up') })).toBe(false);
    expect(isShareable('mockup', {}, at())).toBe(false);
    expect(isShareable('mockup', {}, { ...at(), tool: tool('screen') })).toBe(false);
    expect(isShareable('read_file', { path: 'chart.png' }, { ...at(), tool: tool('read_file') })).toBe(true);
    expect(isShareable('read_file', { path: '.quail/IMAGES/a.png' }, { ...at(), tool: tool('read_file') })).toBe(false);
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
    router.script = [
      thought('before it', LOOKS.read_file[0]),
      { error },
      { error },
      thought('without it', { content: 'No.' }),
    ];
    await say(s, 'Look.');
    router.script = [{ content: 'Yes.' }];
    await say(s, 'Sure?');
    expect(sent(router).map((r) => r.includes('image_url'))).toEqual([false, true, true, false, false]);
    // A refused request goes once more without the reasoning, in case that was the trouble.
    expect(reasoningIn(router)).toEqual([[], ['before it'], [], ['before it'], ['before it', 'without it']]);
  });

  it('and then refuses the message without it ends the turn, and is not asked a third time', async () => {
    const s = session();
    const error = { status: 400, message: 'Provider returned error' };
    router.script = [...LOOKS.read_file, { error }, { error }, { content: 'never asked for' }];
    await expect(say(s, 'Look.')).rejects.toThrow(/Provider returned error/);
    expect(router.requests).toHaveLength(3);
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
    expect(told).toContain('[share] toolPictures = true');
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
