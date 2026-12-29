import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from 'ollama';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { approvalFor } from '../src/agent/approval';
import { callTaint } from '../src/agent/egress';
import type { AgentEvent } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { refusalIn } from '../src/interaction/refusals';
import { modelCapabilities, modelSeesImages } from '../src/llm/client';
import { toOpenAIMessages } from '../src/llm/openai';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import type { ScreenElement } from '../src/screen';
import {
  MAX_IMAGES as MAX_SCREENSHOTS,
  pruneImages as pruneScreenshots,
  IMAGE_REMOVED as SCREENSHOT_REMOVED,
} from '../src/tools/images';
import { type ToolContext, type ToolDef, type ToolResult, toOllamaTool } from '../src/tools/registry';
import {
  elementLine,
  findApp,
  formatLook,
  isQuailTerminal,
  LOOK_MAX_CHARS,
  roleName,
  screenTool,
} from '../src/tools/screen';
import { FakeOllama } from './fake-ollama';

const temp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

const APPS = {
  apps: [
    { name: 'Terminal', bundleId: 'com.apple.Terminal', pid: 400, frontmost: true },
    { name: 'TextEdit', bundleId: 'com.apple.TextEdit', pid: 501, frontmost: false },
    { name: 'Finder', bundleId: 'com.apple.finder', pid: 300, frontmost: false },
  ],
};
const bounds = { x: 0, y: 0, w: 10, h: 10 };
const TREE = {
  pid: 501,
  window: 77,
  snapshot: 'snap1',
  truncated: false,
  elements: [
    { n: 1, depth: 0, role: 'AXWindow', title: 'Untitled', bounds },
    { n: 2, depth: 1, role: 'AXButton', title: 'Save', bounds },
    { n: 3, depth: 1, role: 'AXTextField', description: 'Name', value: 'Ada', bounds },
  ],
};
/** A 1x1 PNG. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

/**
 * A stand-in helper: a Node script that appends its argv to calls.jsonl and answers from responses.json in its
 * folder (by command), so a test can change an answer between calls. `screenshot` writes the PNG (or its answer's own
 * `png`) to --out and answers with that path.
 */
function fakeHelper(responses: Record<string, unknown> = {}) {
  const dir = temp('quail-screentool-');
  const path = join(dir, 'helper');
  const calls = join(dir, 'calls.jsonl');
  const answers = join(dir, 'responses.json');
  const set = (r: Record<string, unknown>) =>
    writeFileSync(
      answers,
      JSON.stringify({
        apps: APPS,
        windows: { windows: [{ id: 77, pid: 501, app: 'TextEdit', title: 'Untitled', bounds }] },
        tree: TREE,
        screenshot: { width: 640, height: 400, scale: 0.5, origin: { x: 100, y: 50 } },
        focus: { ok: true, frontmost: true },
        ...r,
      }),
    );
  set(responses);
  writeFileSync(
    path,
    [
      `#!${process.execPath}`,
      'const fs = require("node:fs");',
      'const argv = process.argv.slice(2);',
      `fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(argv) + "\\n");`,
      `const answers = JSON.parse(fs.readFileSync(${JSON.stringify(answers)}, "utf8"));`,
      'let out = answers[argv[0]] ?? { ok: true };',
      'if (argv[0] === "screenshot" && !out.error) {',
      '  const file = argv[argv.indexOf("--out") + 1];',
      `  fs.writeFileSync(file, Buffer.from(out.png ?? ${JSON.stringify(PNG.toString('base64'))}, "base64"));`,
      '  out = { ...out, png: undefined, path: file };',
      '}',
      'process.stdout.write(JSON.stringify(out));',
    ].join('\n'),
  );
  chmodSync(path, 0o755);
  vi.stubEnv('QUAIL_SCREEN_HELPER', path);
  const argvs = () =>
    existsSync(calls)
      ? readFileSync(calls, 'utf8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l) as string[])
      : [];
  return { set, argvs, last: () => argvs().at(-1) ?? [] };
}

const sig = () => new AbortController().signal;
const ctx = (vision = false) =>
  ({ cwd: tmpdir(), signal: sig(), config: DEFAULTS, canSeeImages: async () => vision }) as unknown as ToolContext;

async function run(t: ToolDef, args: Record<string, unknown>, vision = false): Promise<ToolResult> {
  const out = await t.run(args, ctx(vision));
  return typeof out === 'string' ? { output: out } : out;
}

const optionOf = (argv: string[], name: string) => argv[argv.indexOf(`--${name}`) + 1];

beforeEach(() => {
  vi.stubEnv('QUAIL_DATA_DIR', temp('quail-screentool-data-'));
  // The terminal running the tests must not decide which app counts as quail's own.
  vi.stubEnv('TERM_PROGRAM', '');
  vi.stubEnv('__CFBundleIdentifier', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe('screen look', () => {
  it("reads the named app's tree with this session's numbering and lists elements as lines", async () => {
    const h = fakeHelper();
    const t = screenTool({ session: 'sess-a' });
    const r = await run(t, { action: 'look', app: 'TextEdit' });
    const argv = h.last();
    expect(argv[0]).toBe('tree');
    expect(optionOf(argv, 'pid')).toBe('501');
    expect(optionOf(argv, 'max')).toBe('150');
    expect(optionOf(argv, 'state')).toMatch(/sess-a\.json$/);
    expect(r.output.split('\n')).toEqual([
      'TextEdit window "Untitled" (act on these numbers with click, element):',
      '1 window "Untitled"',
      ' 2 button "Save"',
      ' 3 text field "Name" = "Ada"',
    ]);
    expect(r.isError).toBeFalsy();
  });

  it('reads the front app when none is named, and finds apps by bundle id or part of the name', async () => {
    const h = fakeHelper();
    await run(screenTool(), { action: 'look' });
    expect(optionOf(h.last(), 'pid')).toBe('400');
    expect(findApp(APPS.apps, 'com.apple.textedit')?.pid).toBe(501);
    expect(findApp(APPS.apps, 'text')?.pid).toBe(501);
    expect(findApp(APPS.apps, 'e')).toBeUndefined(); // several match
  });

  it('says which apps are running when the named one is not', async () => {
    fakeHelper();
    const r = await run(screenTool(), { action: 'look', app: 'Pages' });
    expect(r.isError).toBe(true);
    expect(r.output).toMatch(/No running app matches "Pages"; running apps: Terminal, TextEdit, Finder/);
  });

  it('formats roles, placeholders and states compactly', () => {
    const e = (o: Partial<ScreenElement>): ScreenElement => ({ n: 4, depth: 0, role: 'AXButton', bounds, ...o });
    expect(roleName('AXPopUpButton')).toBe('pop up button');
    expect(elementLine(e({ role: 'AXTextField', label: 'Search' }))).toBe('4 text field (placeholder "Search")');
    expect(elementLine(e({ title: 'OK', enabled: false, focused: true }))).toBe('4 button "OK" (disabled) (focused)');
    expect(elementLine(e({ role: 'AXTextArea', value: 'x'.repeat(300) }))).toBe(`4 text area = "${'x'.repeat(100)}…"`);
  });

  it(`caps the output at ${LOOK_MAX_CHARS} characters and says how much was left out`, () => {
    const elements = Array.from({ length: 150 }, (_, i) => ({
      n: i + 1,
      depth: 1,
      role: 'AXStaticText',
      value: `line ${i} ${'y'.repeat(60)}`,
      bounds,
    }));
    const out = formatLook(APPS.apps[1], { ...TREE, elements, truncated: true });
    expect(out.length).toBeLessThanOrEqual(LOOK_MAX_CHARS + 100);
    expect(out).toMatch(/… \d+ more elements not shown; take a screenshot to see the rest$/);
  });
});

describe('screen actions', () => {
  it('lists apps with the front one marked', async () => {
    fakeHelper();
    const r = await run(screenTool(), { action: 'apps' });
    expect(r.output).toBe(
      'Terminal (com.apple.Terminal) [front]\nTextEdit (com.apple.TextEdit)\nFinder (com.apple.finder)',
    );
  });

  it('clicks an element of the last look through its snapshot', async () => {
    const h = fakeHelper();
    const t = screenTool({ session: 'sess-b' });
    await run(t, { action: 'look', app: 'TextEdit' });
    const r = await run(t, { action: 'click', element: 2 });
    const argv = h.last();
    expect(argv.slice(0, 5)).toEqual(['click', '--element', '2', '--snapshot', 'snap1']);
    expect(optionOf(argv, 'state')).toMatch(/sess-b\.json$/);
    expect(r.output).toMatch(/Clicked element 2 in TextEdit/);
  });

  it('refuses an element number before any look, and one meant for another app', async () => {
    const h = fakeHelper();
    const t = screenTool();
    expect((await run(t, { action: 'click', element: 2 })).output).toMatch(/Look again/);
    await run(t, { action: 'look', app: 'TextEdit' });
    const r = await run(t, { action: 'click', element: 2, app: 'Finder' });
    expect(r.output).toMatch(/last look, which was at TextEdit/);
    expect(h.argvs().some((a) => a[0] === 'click')).toBe(false);
  });

  it('maps x and y through the last screenshot, and refuses them without one', async () => {
    const h = fakeHelper();
    const t = screenTool();
    const before = await run(t, { action: 'click', x: 20, y: 10 });
    expect(before.isError).toBe(true);
    expect(before.output).toMatch(/no screenshot yet/);
    await run(t, { action: 'screenshot', app: 'TextEdit' }, true);
    await run(t, { action: 'click', x: 20, y: 10 });
    expect(h.last()).toEqual(['click', '--x', '110', '--y', '55', '--pid', '501', '--bundle', 'com.apple.TextEdit']);
    const outside = await run(t, { action: 'click', x: 700, y: 10 });
    expect(outside.output).toMatch(/outside the screenshot \(640x400 pixels\)/);
  });

  // Elements are numbered from 1; a model that fills in every parameter sends 0 beside the point it wants (#318).
  it.each([0, -1])('takes the point when the element beside it is %d', async (element) => {
    const h = fakeHelper();
    const t = screenTool();
    await run(t, { action: 'look', app: 'Finder' });
    await run(t, { action: 'screenshot', app: 'TextEdit' }, true);
    const args = t.fixArgs!({ action: 'click', element, x: 20, y: 10 });
    expect(t.label!(args)).toBe('click at 20,10 in the screenshot in TextEdit');
    await run(t, args);
    expect(h.last()).toEqual(['click', '--x', '110', '--y', '55', '--pid', '501', '--bundle', 'com.apple.TextEdit']);
  });

  it('never turns an element 0 without a real point into a click in the corner', () => {
    const t = screenTool();
    for (const args of [
      { action: 'click', element: 0 },
      { action: 'click', element: 0, x: 0, y: 0 },
      { action: 'click', element: 2, x: 20, y: 10 },
    ])
      expect(t.fixArgs!(args)).toEqual(args);
  });

  it('types, presses keys and scrolls in the app of the last look', async () => {
    const h = fakeHelper();
    const t = screenTool();
    expect((await run(t, { action: 'type', text: 'hi' })).output).toMatch(/say which app/i);
    await run(t, { action: 'look', app: 'TextEdit' });
    const target = ['--pid', '501', '--bundle', 'com.apple.TextEdit'];
    await run(t, { action: 'type', text: 'hello' });
    expect(h.last()).toEqual(['type', '--text', 'hello', ...target]);
    await run(t, { action: 'key', keys: 'cmd+s' });
    expect(h.last()).toEqual(['key', '--combo', 'cmd+s', ...target]);
    await run(t, { action: 'scroll', dy: 3 });
    expect(h.last()).toEqual(['scroll', '--dy', '3', ...target]);
    await run(t, { action: 'type', text: 'x', app: 'Finder' });
    expect(h.last()).toEqual(['type', '--text', 'x', '--pid', '300', '--bundle', 'com.apple.finder']);
  });

  it('checks a key combo before anything reaches the helper', async () => {
    const h = fakeHelper();
    const t = screenTool();
    await run(t, { action: 'look', app: 'TextEdit' });
    const n = h.argvs().length;
    const r = await run(t, { action: 'key', keys: 'hyper+s' });
    expect(r.isError).toBe(true);
    expect(r.output).toMatch(/hyper in hyper\+s isn't a modifier/i);
    expect(h.argvs().length).toBe(n);
  });

  it('focuses an app by its bundle id', async () => {
    const h = fakeHelper();
    const r = await run(screenTool(), { action: 'focus', app: 'textedit' });
    expect(h.last()).toEqual(['focus', '--app', 'com.apple.TextEdit']);
    expect(r.output).toBe('TextEdit is in front.');
  });
});

describe('screen errors', () => {
  it('turns helper errors into results that say what to do next', async () => {
    const h = fakeHelper();
    const t = screenTool();
    await run(t, { action: 'look', app: 'TextEdit' });
    h.set({ type: { error: "TextEdit isn't in front; focus it first", code: 'focus' } });
    expect((await run(t, { action: 'type', text: 'a' })).output).toBe(
      'TextEdit isn\'t in front; focus it first. Call screen with action focus and app "TextEdit" first, then try again.',
    );
    h.set({
      click: { error: 'snapshot snap1 is out of date (the latest is snap2); read the tree again', code: 'gone' },
    });
    expect((await run(t, { action: 'click', element: 2 })).output).toMatch(/out of date.*\. Look again to get fresh/);
    h.set({ focus: { error: "Finder is running quail itself; quail won't send it clicks or keys", code: 'self' } });
    const self = await run(t, { action: 'focus', app: 'Finder' });
    expect(self.isError).toBe(true);
    expect(self.output).toMatch(/quail never acts on its own terminal/);
    h.set({ tree: { error: 'quail needs the Accessibility permission', code: 'accessibility' } });
    expect((await run(t, { action: 'look' })).output).toMatch(/Tell the user; you cannot turn this on yourself/);
  });

  it("never focuses or sends input to quail's own terminal, even where the helper can't tell", async () => {
    const h = fakeHelper();
    vi.stubEnv('TERM_PROGRAM', 'Apple_Terminal');
    const t = screenTool();
    const focus = await run(t, { action: 'focus', app: 'Terminal' });
    expect(focus).toMatchObject({ isError: true, summary: 'self' });
    expect(focus.output).toMatch(/Terminal is running quail itself.*quail never acts on its own terminal/);
    await run(t, { action: 'look' }); // reading the front app (the terminal) is fine
    expect((await run(t, { action: 'type', text: 'rm -rf ~' })).summary).toBe('self');
    expect((await run(t, { action: 'click', element: 2 })).summary).toBe('self');
    expect(h.argvs().map((a) => a[0])).toEqual(['apps', 'apps', 'tree']);
  });

  it('recognises the terminal by bundle id, TERM_PROGRAM or name', () => {
    const app = (name: string, bundleId: string) => ({ name, bundleId, pid: 1, frontmost: false });
    expect(isQuailTerminal(app('Rex', 'com.superlogical.rex'), { TERM_PROGRAM: 'rex' })).toBe(true);
    expect(isQuailTerminal(app('iTerm2', 'com.googlecode.iterm2'), { TERM_PROGRAM: 'iTerm.app' })).toBe(true);
    expect(
      isQuailTerminal(app('Ghostty', 'com.mitchellh.ghostty'), { __CFBundleIdentifier: 'com.mitchellh.ghostty' }),
    ).toBe(true);
    // Identified as Rex: another terminal isn't quail's own (it still always asks, see the approval tests).
    expect(isQuailTerminal(app('Terminal', 'com.apple.Terminal'), { TERM_PROGRAM: 'rex' })).toBe(false);
    expect(isQuailTerminal(app('TextEdit', 'com.apple.TextEdit'), { TERM_PROGRAM: 'Apple_Terminal' })).toBe(false);
  });

  it("counts every terminal app as quail's own when it can't tell which one quail runs in", () => {
    const app = (name: string, bundleId: string) => ({ name, bundleId, pid: 1, frontmost: false });
    for (const env of [{}, { TERM_PROGRAM: 'tmux' }, { TERM_PROGRAM: 'screen' }]) {
      expect(isQuailTerminal(app('Terminal', 'com.apple.Terminal'), env)).toBe(true);
      expect(isQuailTerminal(app('Ghostty', 'com.mitchellh.ghostty'), env)).toBe(true);
      expect(isQuailTerminal(app('Cursor', 'com.todesktop.230313mzl4w4u92'), env)).toBe(true);
      expect(isQuailTerminal(app('TextEdit', 'com.apple.TextEdit'), env)).toBe(false);
    }
  });

  it("refuses focus and input to any terminal app when quail's own can't be identified", async () => {
    const h = fakeHelper();
    const t = screenTool();
    const r = await run(t, { action: 'focus', app: 'Terminal' });
    expect(r).toMatchObject({ isError: true, summary: 'self' });
    expect(r.output).toMatch(/can't tell which terminal it runs in/);
    expect((await run(t, { action: 'type', app: 'Terminal', text: 'ls' })).summary).toBe('self');
    expect(h.argvs().some((a) => a[0] === 'focus' || a[0] === 'type')).toBe(false);
    // An ordinary app is unaffected.
    expect((await run(t, { action: 'focus', app: 'TextEdit' })).output).toBe('TextEdit is in front.');
  });

  it('says the tool needs a Mac when the helper is missing off macOS', async () => {
    vi.stubEnv('QUAIL_SCREEN_HELPER', '');
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    try {
      const r = await run(screenTool(), { action: 'apps' });
      expect(r).toMatchObject({ isError: true, output: 'The screen tool works only on a Mac.' });
    } finally {
      platform.mockRestore();
    }
  });
});

describe('screen screenshots', () => {
  it('returns the image, deletes the file and remembers the mapping', async () => {
    const h = fakeHelper();
    const r = await run(screenTool(), { action: 'screenshot', app: 'TextEdit' }, true);
    const argv = h.last();
    expect(argv[0]).toBe('screenshot');
    expect(optionOf(argv, 'window')).toBe('77');
    expect(r.images).toEqual([PNG.toString('base64')]);
    expect(existsSync(optionOf(argv, 'out'))).toBe(false);
    expect(r.output).toMatch(/Screenshot of TextEdit window "Untitled", 640x400 pixels/);
  });

  it("answers in words when the model can't see images, without taking one", async () => {
    const h = fakeHelper();
    const r = await run(screenTool(), { action: 'screenshot', app: 'TextEdit' }, false);
    expect(r).toMatchObject({ isError: true, output: "This model can't see images: use look instead." });
    expect(r.images).toBeUndefined();
    expect(h.argvs().some((a) => a[0] === 'screenshot')).toBe(false);
  });

  it(`keeps images until more than ${MAX_SCREENSHOTS} collect, then only the newest`, () => {
    const shot = (i: number): Message => ({
      role: 'tool',
      content: `shot ${i}`,
      tool_name: 'screen',
      images: [`img${i}`],
    });
    const messages: Message[] = [{ role: 'user', content: 'go', images: ['pasted'] }, shot(1), shot(2), shot(3)];
    expect(pruneScreenshots(messages)).toBe(false);
    messages.push(shot(4));
    expect(pruneScreenshots(messages)).toBe(true);
    expect(messages.map((m) => m.images)).toEqual([['pasted'], undefined, undefined, undefined, ['img4']]);
    expect(messages[1].content).toBe(`shot 1\n${SCREENSHOT_REMOVED}`);
    expect(messages[4].content).toBe('shot 4');
  });

  it("counts a llama-server that can't say whether it sees images as blind, where pasting assumes it can", async () => {
    // Nothing listens on port 9: /v1/models and /props both fail.
    setProviders({ ...DEFAULT_PROVIDERS, blind: { kind: 'llama-server', baseUrl: 'http://127.0.0.1:9/v1' } as never });
    try {
      expect(await modelSeesImages('http://127.0.0.1:9', 'blind/m')).toBe(false);
      expect(await modelCapabilities('http://127.0.0.1:9', 'blind/m')).toContain('vision');
    } finally {
      setProviders(DEFAULT_PROVIDERS);
    }
  });

  it('sends screenshots only to llama-server and Ollama models, never to a hosted provider', async () => {
    setProviders({ ...DEFAULT_PROVIDERS, hosted: { kind: 'openai', baseUrl: 'http://127.0.0.1:9/v1' } as never });
    try {
      expect(await modelSeesImages('http://127.0.0.1:9', 'hosted/some-vision-model')).toBe(false);
    } finally {
      setProviders(DEFAULT_PROVIDERS);
    }
  });

  it('sends a tool result with images as content parts to OpenAI-style servers', () => {
    const b64 = PNG.toString('base64');
    const out = toOpenAIMessages([
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ function: { name: 'screen', arguments: { action: 'screenshot' } } }],
      },
      { role: 'tool', content: 'Screenshot of TextEdit', tool_name: 'screen', images: [b64] },
      { role: 'tool', content: 'plain', tool_name: 'screen' },
    ]);
    expect(out[1]).toEqual({
      role: 'tool',
      tool_call_id: 'call_0',
      content: [
        { type: 'text', text: 'Screenshot of TextEdit' },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${b64}` } },
      ],
    });
    expect((out[2] as { content: unknown }).content).toBe('plain');
  });
});

describe('screen risk, labels and taint', () => {
  it('reads safely and acts at exec risk', () => {
    const t = screenTool();
    const risk = (action: string) => (t.risk as (a: unknown, c: ToolContext) => string)({ action }, ctx());
    expect(['apps', 'look', 'screenshot'].map(risk)).toEqual(['safe', 'safe', 'safe']);
    expect(['click', 'type', 'key', 'scroll', 'focus'].map(risk)).toEqual(['exec', 'exec', 'exec', 'exec', 'exec']);
  });

  it('labels each action with exactly what will happen', async () => {
    fakeHelper();
    const t = screenTool();
    const label = (a: Record<string, unknown>) => t.label?.(a as never);
    expect(label({ action: 'type', text: 'hello', app: 'TextEdit' })).toBe('type "hello" into TextEdit');
    await run(t, { action: 'look', app: 'TextEdit' });
    expect(label({ action: 'click', element: 2 })).toBe('click element 2 (button "Save") in TextEdit');
    expect(label({ action: 'type', text: 'hello' })).toBe('type "hello" into TextEdit');
    expect(label({ action: 'key', keys: 'cmd+s' })).toBe('press cmd+s in TextEdit');
    expect(label({ action: 'scroll', dy: -5 })).toBe('scroll up 5 lines in TextEdit');
    expect(label({ action: 'focus', app: 'Safari' })).toBe('bring Safari to the front');
  });

  it('shows the whole text to type up to 500 characters, with Return shown as ⏎', () => {
    const t = screenTool();
    const label = (a: Record<string, unknown>) => t.label?.(a as never);
    const long = 'a'.repeat(620);
    expect(label({ action: 'type', app: 'TextEdit', text: long })).toBe(
      `type "${'a'.repeat(500)}… (+120 more characters)" into TextEdit`,
    );
    expect(label({ action: 'type', app: 'TextEdit', text: 'one\ntwo' })).toBe('type "one⏎two" into TextEdit');
    expect(label({ action: 'type', app: 'TextEdit', text: 'ls -la\n' })).toBe(
      'type "ls -la" into TextEdit, then presses Return',
    );
    expect(label({ action: 'type', app: 'TextEdit', text: 'x\r\n\n' })).toBe(
      'type "x" into TextEdit, then presses Return 2 times',
    );
  });

  it('taints the conversation on every read, live and in a saved conversation', () => {
    const t = screenTool();
    const c = { cwd: tmpdir(), tool: t };
    expect(callTaint('screen', { action: 'look' }, c)).toBe('looked at the screen (screen look)');
    expect(callTaint('screen', { action: 'screenshot' }, c)).toMatch(/looked at the screen/);
    expect(callTaint('screen', { action: 'apps' }, c)).toMatch(/looked at the screen/);
    expect(callTaint('screen', { action: 'type', text: 'x' }, c)).toBeUndefined();
    expect(callTaint('screen', { action: 'look' }, { cwd: tmpdir() })).toMatch(/looked at the screen/);
  });

  /** The approval for one call, with the screen tool's own state as it is now. */
  function decide(t: ToolDef, args: Record<string, unknown>, o: { auto: boolean; offline: boolean; allow?: boolean }) {
    const home = temp('quail-screentool-home-');
    return approvalFor(t, args, t.risk === 'safe' ? 'safe' : (t.risk as (a: unknown) => 'safe' | 'exec')(args), {
      rules: { allow: [], ask: [], deny: [] },
      cwd: home,
      ctx: { ...ctx(), config: { ...DEFAULTS, sandbox: true } } as ToolContext,
      auto: o.auto,
      allowed: new Set(o.allow ? ['screen'] : []),
      egress: { read: 'looked at the screen (screen look)' },
      egressOffline: o.offline,
    });
  }

  it('runs input to an ordinary app in auto mode, whether or not the sandbox can go offline', async () => {
    fakeHelper();
    const t = screenTool();
    await run(t, { action: 'look', app: 'TextEdit' });
    for (const offline of [true, false])
      for (const args of [
        { action: 'type', text: 'hello' },
        { action: 'key', keys: 'cmd+s' },
        { action: 'click', element: 2 },
        { action: 'type', app: 'TextEdit', text: 'x' },
      ]) {
        expect(decide(t, args, { auto: true, offline })).toEqual({ ask: false });
        expect(decide(t, args, { auto: false, offline })).toEqual({ ask: true });
      }
    expect(decide(t, { action: 'look' }, { auto: false, offline: false })).toEqual({ ask: false });
  });

  it('always asks before input to a terminal or an app that can run commands, even in auto mode', async () => {
    fakeHelper();
    const t = screenTool();
    const apps = ['Terminal', 'iTerm2', 'Ghostty', 'WezTerm', 'Warp', 'Rex', 'kitty', 'Alacritty', 'Hyper', 'Tabby'];
    const editors = ['Visual Studio Code', 'Code', 'Cursor', 'Windsurf', 'Zed'];
    const scripting = ['Script Editor', 'Automator', 'Shortcuts', 'com.mitchellh.ghostty', 'term'];
    for (const app of [...apps, ...editors, ...scripting])
      for (const offline of [true, false])
        for (const action of [
          { action: 'type', text: 'ls' },
          { action: 'key', keys: 'return' },
          { action: 'click', element: 2 },
        ]) {
          const r = decide(t, { ...action, app }, { auto: true, offline, allow: true });
          expect(r.ask, `${action.action} ${app}`).toBe(true);
          expect(r.reason).toMatch(/can run commands/);
        }
  });

  it('always asks when the last look was at a terminal, and when the target is unknown', async () => {
    const h = fakeHelper();
    const t = screenTool();
    const unknown = decide(t, { action: 'type', text: 'ls' }, { auto: true, offline: true });
    expect(unknown).toMatchObject({ ask: true, reason: expect.stringMatching(/can't tell which app/) });
    h.set({ tree: { ...TREE, pid: 400 } });
    await run(t, { action: 'look', app: 'Terminal' });
    for (const offline of [true, false]) {
      expect(decide(t, { action: 'type', text: 'ls' }, { auto: true, offline }).ask).toBe(true);
      expect(decide(t, { action: 'click', element: 2 }, { auto: true, offline }).ask).toBe(true);
    }
  });
});

describe('screen tool declaration', () => {
  it('has the same schema bytes in every session, whatever the platform', () => {
    const bytes = () => JSON.stringify(toOllamaTool(screenTool()));
    const first = bytes();
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    try {
      expect(bytes()).toBe(first);
    } finally {
      platform.mockRestore();
    }
    const declared = JSON.parse(first);
    expect(Object.keys(declared.function.parameters.properties)).toEqual([
      'action',
      'app',
      'element',
      'x',
      'y',
      'text',
      'keys',
      'dy',
    ]);
    expect(declared.function.parameters.required).toEqual(['action']);
    expect(declared.function.description.length).toBeLessThan(300);
  });
});

describe('screen in a session', () => {
  const fake = new FakeOllama();
  beforeAll(() => fake.start());
  afterAll(() => fake.close());
  beforeEach(() => {
    fake.reset();
    vi.stubEnv('QUAIL_CONFIG_DIR', temp('quail-screentool-config-'));
    const data = temp('quail-screentool-sdata-');
    vi.stubEnv('QUAIL_DATA_DIR', data);
    vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  });

  async function session(mode: 'chat' | 'code') {
    const { createSession } = await import('../src/modes');
    const config: Config = {
      ...structuredClone(DEFAULTS),
      host: fake.host,
      grounding: 'off',
      checkpoints: false,
      checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false },
      // No heavy model: a stopped repeat hands the turn over at once, and these tests are about the screen tool.
      models: {
        ...DEFAULTS.models,
        code: 'small',
        chat: 'small',
        ask: 'small',
        fast: 'small',
        agent: 'small',
        heavy: '',
      },
    };
    return createSession({ config, mode, cwd: temp('quail-screentool-proj-'), model: 'small' });
  }
  const call = (args: Record<string, unknown>) => ({ tool_calls: [{ function: { name: 'screen', arguments: args } }] });
  async function collect(gen: AsyncGenerator<AgentEvent>) {
    const evs: AgentEvent[] = [];
    for await (const e of gen) evs.push(e);
    return evs;
  }

  it('is declared in chat and code mode, not ask', async () => {
    expect((await session('chat')).tools.map((t) => t.name)).toContain('screen');
    expect((await session('code')).tools.map((t) => t.name)).toContain('screen');
    const { toolsFor } = await import('../src/modes');
    expect(toolsFor('ask', DEFAULTS).map((t) => t.name)).not.toContain('screen');
  });

  it('sends screenshots to a vision model and drops old ones once too many collect', async () => {
    fakeHelper();
    fake.capabilities = ['completion', 'tools', 'vision'];
    const s = await session('chat');
    const shots = MAX_SCREENSHOTS + 1;
    // A typed character between shots, as in real use: the repeat guard stops identical calls with nothing between.
    fake.script = [
      ...Array.from({ length: shots }, (_, i) => [
        call({ action: 'screenshot', app: 'TextEdit' }),
        call({ action: 'type', app: 'TextEdit', text: String(i) }),
      ]).flat(),
      { content: 'done' },
    ];
    const events = await collect(s.run('look at TextEdit', { signal: sig(), approve: async () => 'yes' as const }));
    const last = fake.requests.at(-1)!;
    const results = last.messages.filter((m) => m.role === 'tool' && m.content.startsWith('Screenshot'));
    expect(results.map((m) => m.images?.length ?? 0)).toEqual([0, 0, 0, 1]);
    expect(results[0].content).toContain(SCREENSHOT_REMOVED);
    // The transcript never carries the image.
    const ends = events.filter((e) => e.type === 'tool_end') as { result: ToolResult }[];
    expect(ends.every((e) => e.result.images === undefined)).toBe(true);
    // A request before the pruning saw every image so far.
    const before = fake.requests[2 * MAX_SCREENSHOTS - 1].messages;
    expect(before.filter((m) => m.images?.length).length).toBe(MAX_SCREENSHOTS);
  });

  it('lets a long task look and click many times in one turn', async () => {
    const h = fakeHelper();
    const s = await session('chat');
    const rounds = 8;
    fake.script = [
      ...Array.from({ length: rounds }, (_, i) => [
        call({ action: 'look', app: 'TextEdit' }),
        call({ action: 'click', element: 2 + (i % 2) }),
      ]).flat(),
      { content: 'done' },
    ];
    await collect(s.run('click through', { signal: sig(), approve: async () => 'yes' as const }));
    const runs = h.argvs().map((a) => a[0]);
    expect(runs.filter((c) => c === 'tree').length).toBe(rounds);
    expect(runs.filter((c) => c === 'click').length).toBe(rounds);
    expect(fake.requests.at(-1)!.messages.some((m) => /already made this exact call/.test(m.content))).toBe(false);
  });

  it('still stops a look repeated with nothing done in between', async () => {
    fakeHelper();
    const s = await session('chat');
    fake.script = [...Array.from({ length: 3 }, () => call({ action: 'look', app: 'TextEdit' })), { content: 'done' }];
    await collect(s.run('look', { signal: sig(), approve: async () => 'yes' as const }));
    expect(fake.requests.at(-1)!.messages.at(-1)!.content).toMatch(/already made this exact call/);
  });

  describe('a step made again and again (#485)', { timeout: 30_000 }, () => {
    const look = { action: 'look', app: 'TextEdit' };
    const scroll = { action: 'scroll', dy: 5 };
    const tab = { action: 'key', keys: 'tab' };
    const next = { action: 'click', element: 2 };
    /** A look, then `n` rounds of these calls with a look after each one. */
    const looking = (n: number, ...steps: Record<string, unknown>[]) => [
      look,
      ...Array.from({ length: n }, () => steps.flatMap((step) => [step, look])).flat(),
    ];
    type Tree = Omit<typeof TREE, 'elements'> & { elements: Record<string, unknown>[] };
    const windowOf = (elements: Record<string, unknown>[]): Tree => ({ ...TREE, elements });
    /** The same controls, `n` scrolls further up: a look lists the same lines. */
    const scrolled = (n: number) => windowOf(TREE.elements.map((e) => ({ ...e, bounds: { ...bounds, y: -40 * n } })));
    const focused = (n: number) =>
      windowOf(
        TREE.elements.concat(TREE.elements, TREE.elements, TREE.elements).map((e, i) => ({ ...e, focused: i === n })),
      );
    const page = (n: number) => windowOf(TREE.elements.map((e) => ({ ...e, title: `Step ${n}` })));
    const clock = (n: number) => windowOf([...TREE.elements, { ...TREE.elements[2], n: 4, value: `12:00:0${n}` }]);
    const still = () => TREE;

    /**
     * Runs a turn of these calls, in which TextEdit's window is `shownAfter(n)` once n steps have run (a look needs no
     * approval, so it is none). Which calls, by position, were refused as repeats, what the model was told of each, and
     * the turn's events. `answersAt(n)`: what else the helper answers from the nth step on.
     */
    async function refused(
      calls: Record<string, unknown>[],
      shownAfter: (n: number) => Tree,
      answersAt: (n: number) => Record<string, unknown> = () => ({}),
    ) {
      const h = fakeHelper({ tree: shownAfter(0) });
      const s = await session('chat');
      let steps = 0;
      const approve = async () => {
        steps++;
        const png = Buffer.from(JSON.stringify(shownAfter(steps))).toString('base64');
        h.set({
          tree: shownAfter(steps),
          screenshot: { width: 640, height: 400, scale: 0.5, origin: { x: 0, y: 0 }, png },
          ...answersAt(steps),
        });
        return 'yes' as const;
      };
      fake.script = [...calls.map(call), { content: 'done' }];
      const events = await collect(s.run('work through it', { signal: sig(), approve }));
      const results = s.conversation.view.messages.filter((m) => m.role === 'tool');
      const at = results.flatMap((m, i) => (/already made this exact call/.test(m.content) ? [i] : []));
      return { at, told: at.map((i) => results[i].content), events };
    }

    it.each([
      ['scroll', scroll, scrolled],
      ['Tab', tab, focused],
      ['click on Next', next, page],
    ])('goes on while each look shows what the %s did', async (_, step, shownAfter) => {
      const { at, events } = await refused(looking(8, step), shownAfter);
      expect(at).toEqual([]);
      // What a look compares stays with the guard: it is a whole window, and no client draws it.
      expect(JSON.stringify(events)).not.toContain('"shows"');
    });

    it('goes on while each screenshot shows what it did', async () => {
      fake.capabilities = ['completion', 'tools', 'vision'];
      // Named, since only a look says which app a scroll goes to.
      const inTextEdit = { ...scroll, app: 'TextEdit' };
      const calls = looking(8, inTextEdit).map((c) => (c === look ? { ...look, action: 'screenshot' } : c));
      expect((await refused(calls, scrolled)).at).toEqual([]);
    });

    it.each([
      ['scroll', scroll],
      ['Tab', tab],
      ['click on Next', next],
    ])('stops the third %s when the looks show the same screen', async (_, step) => {
      expect((await refused(looking(3, step), still)).at).toEqual([5]);
    });

    it('stops the third one in a row made without a look, whatever it does', async () => {
      expect((await refused([look, tab, tab, tab, look], focused)).at).toEqual([3]);
    });

    it('goes on when the turn begins with two steps and looks only then', async () => {
      const inTextEdit = { ...scroll, app: 'TextEdit' };
      const calls = Array.from({ length: 3 }, () => [inTextEdit, inTextEdit, look]).flat();
      expect((await refused(calls, scrolled)).at).toEqual([]);
    });

    describe('when the window has more elements than a look lists (#514)', () => {
      const cut = (tree: Tree): Tree => ({ ...tree, truncated: true });

      it.each([
        ['scroll', scroll],
        ['Tab', tab],
        ['Option+Right', { action: 'key', keys: 'option+right' }],
      ])('goes on with the %s though the list stays the same: the rest may have moved', async (_, step) => {
        expect((await refused(looking(9, step), () => cut(TREE))).at).toEqual([]);
      });

      // "Add" pressed ten times adds ten: what a look can't show is no reason to press it again.
      it.each([
        ['click', next],
        ['typing of the same text', { action: 'type', text: 'milk' }],
        // Each of these can send, delete or paste.
        ['Return', { action: 'key', keys: 'return' }],
        ['Delete', { action: 'key', keys: 'delete' }],
        ['Command+V', { action: 'key', keys: 'cmd+v' }],
      ])('stops the third %s, and says that it may have worked and where to read on', async (_, step) => {
        const { at, told } = await refused(looking(3, step), () => cut(TREE));
        expect(at).toEqual([5]);
        expect(told[0]).toBe(
          'You already made this exact call several times. The last look lists only the first part of its window, so this call may have worked without showing there. Look at the window again, read further down the list (take a screenshot, or scroll and look), or answer the user.',
        );
        // Opened again later, the conversation still knows it for a call that never ran.
        expect(refusalIn(told[0])).toEqual({ summary: 'repeated call' });
      });

      // The scroll that worked may have moved something; the two that failed after it did not.
      it.each([
        ['from the start', 1, [4, 5, 6]],
        ['after one that worked', 2, [6, 7, 8]],
      ])('stops a scroll that fails %s after two failures', async (_, from, at) => {
        const failing = (n: number) =>
          n >= from ? { scroll: { error: 'TextEdit is not in front', code: 'focus' } } : {};
        expect((await refused(looking(8, scroll), () => cut(TREE), failing)).at).toEqual(at);
      });

      // The click and the look are refused in different words, by turns: still one model stuck on one thing.
      it('ends the turn as early as in a window that is listed whole', async () => {
        const end = async (window: Tree) => {
          const { at, events } = await refused(looking(12, next), () => window);
          return { at, notice: events.flatMap((e) => (e.type === 'notice' && e.ends ? [e.text] : [])) };
        };
        const ended = await end(cut(TREE));
        expect(ended.at).toEqual([5, 7, 8, 9]);
        expect(ended.notice[0]).toMatch(/^Stopped the turn: the model's last 3 steps made no call that could run\./);
        expect(ended).toEqual(await end(TREE));
      });

      it('answers a key that does not exist like any mistake', async () => {
        const { at, events } = await refused([look, { action: 'key', keys: 'cmd+nonsense' }, look], () => cut(TREE));
        expect(at).toEqual([]);
        expect(JSON.stringify(events)).toMatch(/unknown key nonsense/i);
      });

      it('counts clicks as in a window that is listed whole', async () => {
        const list = (n: number) => cut(clock(n));
        expect((await refused(looking(7, next), list)).at).toEqual([13]);
        expect((await refused([look, next, next, next, look], () => cut(TREE))).at).toEqual([3]);
        expect((await refused(looking(8, next), (n) => cut(page(n)))).at).toEqual([]);
      });

      it('says so only of a call that may have done something out of sight', async () => {
        const unseen = /may have worked without showing there\. Look at the window again/;
        expect((await refused([look, tab, tab, tab], () => cut(TREE))).told[0]).toMatch(unseen);
        const usual = /^You already made this exact call several times\. Use the earlier results, /;
        expect((await refused(looking(3, next), still)).told[0]).toMatch(usual);
        expect((await refused(looking(11, scroll), () => cut(TREE))).told[0]).toMatch(usual);
        // Only the first look was cut: the later ones would have shown it.
        expect((await refused(looking(3, next), (n) => (n ? TREE : cut(TREE)))).told[0]).toMatch(usual);
        // Each of these clicks showed in the list.
        expect((await refused(looking(11, next), (n) => cut(page(n)))).told[0]).toMatch(usual);
        expect((await refused([look, look, look], () => cut(TREE))).told[0]).toMatch(usual);
        // No screenshot was taken, so a click on a point fails: it can't have worked.
        const point = { action: 'click', x: 5, y: 5 };
        expect((await refused([look, point, point, point], () => cut(TREE))).told[0]).toMatch(usual);
      });

      it('stops the eleventh, and the third in a row made without a look', async () => {
        expect((await refused(looking(12, scroll), () => cut(TREE))).at[0]).toBe(21);
        expect((await refused([look, tab, tab, tab, look], () => cut(TREE))).at).toEqual([3]);
      });

      it('stops two steps that undo each other as early as ever when the list shows it', async () => {
        const up = { action: 'scroll', dy: -5 };
        expect((await refused(looking(12, scroll, up), (n) => cut(scrolled(n % 2)))).at[0]).toBe(27);
      });
    });

    it('stops two steps that undo each other, and ends the turn', async () => {
      const up = { action: 'scroll', dy: -5 };
      const { at, events } = await refused(looking(12, scroll, up), (n) => scrolled(n % 2));
      expect(at[0]).toBe(27);
      expect(events.at(-1)).toMatchObject({ type: 'notice', ends: true });
    });

    it('stops the eleventh scroll of a page that never ends, and ends the turn', async () => {
      const { at, events } = await refused(looking(14, scroll), scrolled);
      expect(at[0]).toBe(21);
      expect(events.at(-1)).toMatchObject({ type: 'notice', ends: true });
    });

    it('stops a step without effect after a few when only a clock on the screen moves', async () => {
      expect((await refused(looking(7, tab), clock)).at).toEqual([13]);
    });
  });

  it("tells a model that can't see images to use look", async () => {
    fakeHelper();
    const s = await session('chat');
    fake.script = [call({ action: 'screenshot', app: 'TextEdit' }), { content: 'ok' }];
    await collect(s.run('look', { signal: sig(), approve: async () => 'yes' as const }));
    const result = fake.requests[1].messages.at(-1)!;
    expect(result.content).toBe("This model can't see images: use look instead.");
    expect(result.images).toBeUndefined();
  });

  it('taints the conversation after a look, so later network calls ask', async () => {
    fakeHelper();
    const s = await session('chat');
    fake.script = [call({ action: 'look', app: 'TextEdit' }), { content: 'ok' }];
    await collect(s.run('look', { signal: sig(), approve: async () => 'yes' as const }));
    expect(s.egress.taint).toBe('looked at the screen (screen look)');
  });
});
