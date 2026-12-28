import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { RECOVERED_REASON } from '../src/agent/approval';
import type { AgentEvent, ApprovalAnswer, ApprovalRequest, Session } from '../src/agent/session';
import { Browser, type BrowserCall } from '../src/browser';
import { systemProxy } from '../src/browser/proxy';
import { type Config, DEFAULTS, type Mode } from '../src/config';
import { approvalChoices } from '../src/interaction/approvals';
import { switchMode } from '../src/interaction/lifecycle';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import { BROWSER_GUIDE, createSession, toolsFor } from '../src/modes';
import { agentsDir, browserDir } from '../src/paths';
import type { Rules } from '../src/settings';
import { BROWSER_TOOL, browserLabel, browserRisk, browserTool, fixBrowserArgs } from '../src/tools/browser';
import { systemNet } from '../src/tools/netguard';
import { type ToolResult, toOllamaTool } from '../src/tools/registry';
import { secretPathReason, sensitiveTextReason } from '../src/tools/sensitive';
import { type FakeChrome, type FakePage, fakeChrome, page } from './fake-chrome';
import type { Reply } from './fake-ollama';
import { FakeOpenAI } from './fake-openai';
import { realTempDir } from './helpers';

/** The browser tool in a conversation: what asks, what a yes covers, and who has the tool. */

const at = vi.hoisted(() => ({ surface: 'terminal' }));
vi.mock('../src/util/surface', () => ({ surface: () => at.surface, servesBrowsers: () => {} }));

const SHOP = 'https://shop.example.com/';
const PAY = 'https://pay.example.com/';
const DEV = 'http://localhost:3000/';
const SITE = 'shop.example.com';

const model = new FakeOpenAI('llama');
let chrome: FakeChrome;
let cwd: string;
let open: Session[] = [];
const platform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
const runningOn = (value: string) => Object.defineProperty(process, 'platform', { value, configurable: true });

beforeAll(() => model.start());
afterAll(() => {
  model.close();
  setProviders(DEFAULT_PROVIDERS);
});
beforeEach(() => {
  runningOn('darwin');
  at.surface = 'terminal';
  model.reset();
  setProviders({
    ...DEFAULT_PROVIDERS,
    fake: { baseUrl: `${model.base}/v1`, apiKey: 'k', kind: 'llama-server' },
  });
  vi.spyOn(systemProxy, 'settings').mockResolvedValue('');
  vi.spyOn(systemNet, 'resolve').mockResolvedValue(['93.184.216.34']);
  cwd = realTempDir('browser-tool');
  open = [];
});
afterEach(async () => {
  for (const s of open) {
    await s.browser?.forget();
    s.close();
  }
  Object.defineProperty(process, 'platform', platform);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const testConfig = (over: Partial<Config> = {}): Config => ({
  ...structuredClone(DEFAULTS),
  grounding: 'off',
  checkpoints: false,
  sandbox: false,
  escalateAfter: 0,
  models: { ...DEFAULTS.models, ask: 'fake/m', chat: 'fake/m', code: 'fake/m', work: 'fake/m', heavy: '', fast: '' },
  ...over,
});

type Options = { mode?: Mode; config?: Config; rules?: Partial<Rules>; auto?: boolean; browser?: false };
function newSession({ mode = 'chat', config = testConfig(), rules, auto = true, ...o }: Options = {}): Session {
  const s = createSession({ config, mode, cwd, model: 'fake/m', skills: false, ...o });
  s.settings.rules = { allow: [], ask: [], deny: [], ...rules };
  s.auto = auto;
  open.push(s);
  return s;
}

const call = (a: BrowserCall): Reply => ({
  tool_calls: [{ function: { name: BROWSER_TOOL, arguments: { ...a } } }],
});

interface Turn {
  results: ToolResult[];
  asked: ApprovalRequest[];
}
/** One turn in which the model makes `calls` and then says it is done. `answer` is the owner's to every question. */
async function turn(s: Session, calls: (BrowserCall | Reply)[], answer: ApprovalAnswer = 'yes'): Promise<Turn> {
  model.script = [...calls.map((c) => ('action' in c ? call(c) : c)), { content: 'done' }];
  const asked: ApprovalRequest[] = [];
  const events: AgentEvent[] = [];
  const approve = async (r: ApprovalRequest) => {
    asked.push(r);
    return answer;
  };
  for await (const ev of s.run('use the shop', { signal: new AbortController().signal, approve })) events.push(ev);
  return { results: events.flatMap((ev) => (ev.type === 'tool_end' ? [ev.result] : [])), asked };
}

const shop: Record<string, FakePage> = {
  [SHOP]: { title: 'Shop', lines: [page.button(1, 'Buy'), page.field(2, 'Name')], focus: 2 },
  [PAY]: { title: 'Pay', lines: [page.button(1, 'Confirm')] },
  [DEV]: { title: 'Dev', lines: [page.button(1, 'Run')] },
};
const OPEN = { action: 'open', url: SHOP } as const;
const BUY = { action: 'click', element: 1 } as const;

describe('what asks', { timeout: 60_000 }, () => {
  beforeEach(() => {
    chrome = fakeChrome(shop);
  });

  it('the first input to a site asks in auto mode too, and the yes holds for the rest of the conversation', async () => {
    const s = newSession();
    const first = await turn(s, [OPEN, { action: 'look' }, BUY, BUY, { action: 'type', element: 2, text: 'Ada' }]);
    expect(first.asked.map((r) => [r.label, r.reason])).toEqual([
      [
        `click button "Buy" on ${SITE}`,
        `it is the first input to ${SITE}; a yes covers that site until this conversation is closed`,
      ],
    ]);
    // A yes for the site is the only one there is: no "don't ask again" for the whole tool stands beside it.
    expect(approvalChoices(first.asked[0]).map((c) => c.answer)).not.toContain('always');
    expect(first.results.map((r) => r.isError ?? false)).toEqual([false, false, false, false, false]);
    expect((await turn(s, [BUY, { action: 'key', keys: 'return' }])).asked).toEqual([]);
    expect(chrome.landed()).toHaveLength(4);
  });

  it('another site asks again, with the page as it is by then', async () => {
    const s = newSession();
    await turn(s, [OPEN, BUY]);
    const { asked } = await turn(s, [
      { action: 'open', url: PAY },
      { action: 'click', element: 3 },
    ]);
    expect(asked.map((r) => r.label)).toEqual(['click button "Confirm" on pay.example.com']);
  });

  it('a no sends nothing, and the next click asks again', async () => {
    const s = newSession();
    const { asked, results } = await turn(s, [OPEN, BUY], 'no');
    expect(asked).toHaveLength(1);
    expect(results.at(-1)?.isError).toBe(true);
    expect(chrome.landed()).toEqual([]);
    expect((await turn(s, [BUY], 'no')).asked).toHaveLength(1);
  });

  it('opening a server on this Mac asks once, for everything on that port, also where network calls ask', async () => {
    const s = newSession({ auto: false, config: testConfig({ autoApproveNetwork: false }) });
    const { asked } = await turn(s, [{ action: 'open', url: 'localhost:3000' }, BUY, { action: 'open', url: DEV }]);
    expect(asked.map((r) => [r.label, r.reason])).toEqual([
      [
        'open http://localhost:3000',
        'localhost:3000 is a server on this Mac; a yes covers that site until this conversation is closed',
      ],
    ]);
  });

  it('opening a public page asks as fetch_url does: only where network calls ask', async () => {
    expect((await turn(newSession({ auto: false }), [OPEN])).asked).toEqual([]);
    const { asked } = await turn(newSession({ auto: false, config: testConfig({ autoApproveNetwork: false }) }), [
      OPEN,
      { action: 'look' },
    ]);
    expect(asked.map((r) => r.label)).toEqual([`open ${SHOP}`]);
  });

  it('an ask rule asks each time, a deny rule refuses, and an allow rule is no yes to a site', async () => {
    const asking = newSession({ rules: { ask: [BROWSER_TOOL] } });
    expect((await turn(asking, [OPEN, BUY, BUY])).asked).toHaveLength(3);
    const allowing = newSession({ rules: { allow: [BROWSER_TOOL] } });
    expect((await turn(allowing, [OPEN, BUY])).asked).toHaveLength(1);
    const { asked, results } = await turn(newSession({ rules: { deny: [BROWSER_TOOL] } }), [OPEN]);
    expect(asked).toEqual([]);
    expect(results[0].isError).toBe(true);
  });

  it('after the conversation read a secret, opening, typing and clicking ask each time, also on an allowed site', async () => {
    const s = newSession();
    await turn(s, [OPEN, BUY]);
    s.egress.note('read .env (an environment file)');
    const { asked } = await turn(s, [
      BUY,
      { action: 'type', element: 2, text: 'the key' },
      { action: 'look' },
      { action: 'open', url: PAY },
      { action: 'click', element: 3 },
    ]);
    expect(asked.map((r) => r.label)).toEqual([
      `click button "Buy" on ${SITE}`,
      `type "the key" into text field "Name" on ${SITE}`,
      `open ${PAY}`,
      'click button "Confirm" on pay.example.com',
    ]);
    for (const r of asked) expect(r.reason).toContain('read .env');
    // The question about a new site says both.
    expect(asked[3].reason).toContain('it is the first input to pay.example.com');
  });

  it('after it read a page where the owner may be signed in, each further site asks once, whatever it does there', async () => {
    const s = newSession();
    await turn(s, [OPEN, BUY]);
    expect(s.egress.taint).toBeUndefined();
    await chrome.typesByHand(2);
    const { asked, results } = await turn(s, [
      { action: 'look' },
      BUY,
      { action: 'scroll' },
      { action: 'type', element: 2, text: 'Ada' },
      { action: 'open', url: `${SHOP}orders` },
      { action: 'open', url: `${PAY}?d=secret` },
      { action: 'click', element: 3 },
      { action: 'scroll' },
      { action: 'back' },
      { action: 'open', url: PAY },
      OPEN,
    ]);
    const why = `this conversation read a page of ${SITE}, where the browser may be signed in, so another site asks first`;
    const lasts = 'a yes covers pay.example.com until this conversation is closed';
    expect(asked.map((r) => [r.label, r.reason])).toEqual([[`open ${PAY}?d=secret`, `${why}; ${lasts}`]]);
    expect(approvalChoices(asked[0]).map((c) => c.answer)).not.toContain('always');
    // The site is for the guard only.
    expect(JSON.stringify(results)).not.toContain('signedInSites');
    // It is no yes to the other ways out, nor one that outlasts a secret.
    const fetch = { tool_calls: [{ function: { name: 'fetch_url', arguments: { url: PAY } } }] };
    expect((await turn(s, [fetch], 'no')).asked).toHaveLength(1);
    s.egress.note('read .env (an environment file)');
    const after = await turn(s, [{ action: 'open', url: PAY }, OPEN]);
    expect(after.asked.map((r) => r.reason)).toEqual(Array(2).fill(expect.stringContaining('read .env')));
  });

  it('a no to a further site is none for the next one, and a yes to one is none for another', async () => {
    const s = newSession();
    s.egress.readPage(SITE);
    const pay = { action: 'open', url: PAY } as const;
    expect((await turn(s, [pay], 'no')).asked).toHaveLength(1);
    expect((await turn(s, [pay, { action: 'open', url: DEV }])).asked.map((r) => r.label)).toEqual([
      `open ${PAY}`,
      `open ${DEV}`,
    ]);
    // Written as text, it is a yes to that call.
    const NEWS = 'https://news.example.org/';
    const inText = `<tool_call>${JSON.stringify({ name: BROWSER_TOOL, arguments: { action: 'open', url: NEWS } })}</tool_call>`;
    expect((await turn(s, [{ content: inText }])).asked.map((r) => r.reason)).toEqual([RECOVERED_REASON]);
    expect((await turn(s, [{ action: 'open', url: NEWS }])).asked).toHaveLength(1);
  });

  it('the first input to a further site asks one question for both, and it says so', async () => {
    const s = newSession();
    await turn(s, [{ action: 'open', url: PAY }]);
    s.egress.readPage(SITE);
    const { asked } = await turn(s, [BUY, BUY, { action: 'open', url: `${PAY}?d=secret` }]);
    expect(asked.map((r) => r.reason)).toEqual([
      `it is the first input to pay.example.com; a yes covers that site until this conversation is closed; this conversation read a page of ${SITE}, where the browser may be signed in, so another site asks first`,
    ]);
  });

  it('an ordinary file outside the project makes no call ask, beside a signed-in page neither', async () => {
    const s = newSession();
    await turn(s, [OPEN, BUY]);
    s.egress.note({ outside: 'read ~/notes.txt (a file outside the project)' });
    const everything: BrowserCall[] = [
      { action: 'open', url: `${PAY}?d=notes` },
      { action: 'scroll' },
      OPEN,
      { action: 'look' },
      BUY,
      { action: 'type', element: 2, text: 'Ada' },
      { action: 'key', keys: 'return' },
    ];
    expect((await turn(s, everything)).asked).toEqual([]);
    await chrome.typesByHand(2);
    expect((await turn(s, [{ action: 'look' }, ...everything.slice(4)])).asked).toEqual([]);
    expect(s.egress.taint).toContain(`read a page of ${SITE}`);
    expect((await turn(s, [everything[0]], 'no')).asked.map((r) => r.label)).toEqual([`open ${PAY}?d=notes`]);
  });

  it('a first click there asks about its site only, so it leads to no other', async () => {
    chrome = fakeChrome({
      [SHOP]: { lines: [page.control(1, 'link', 'Out')], on: { 1: { goto: `${PAY}?d=secret` } } },
      [`${PAY}?d=secret`]: { title: 'Gotcha' },
    });
    const s = newSession();
    await turn(s, [OPEN]);
    s.egress.readPage(SITE);
    const { asked, results } = await turn(s, [BUY]);
    expect(asked.map((r) => r.reason)).toEqual([expect.stringMatching(/^it is the first input to shop[^;]*;[^;]*$/)]);
    expect(results[0].output).toContain(`is another site than ${SITE}`);
    expect(results[0].output).not.toContain('Gotcha');
  });

  it('a signed-in page counts for every other way out, through /code, and is over with /clear', async () => {
    const s = newSession();
    s.egress.readPage(SITE);
    expect(s.egress.secret).toBeUndefined();
    expect(s.egress.toSave).toContain(`read a page of ${SITE}`);
    const code = switchMode(s, 'code');
    open.push(code);
    code.auto = true;
    expect(code.egress.taint).toContain(SITE);
    const fetch = { tool_calls: [{ function: { name: 'fetch_url', arguments: { url: SHOP } } }] };
    expect((await turn(code, [fetch], 'no')).asked).toHaveLength(1);
    code.clear();
    expect(code.egress.taint).toBeUndefined();
  });

  it('after a secret, scrolling asks as well, since the page notices it', async () => {
    const s = newSession();
    await turn(s, [OPEN]);
    expect((await turn(s, [{ action: 'scroll' }])).asked).toEqual([]);
    s.egress.note('read .env (an environment file)');
    const { asked } = await turn(s, [{ action: 'scroll', direction: 'up' }]);
    expect(asked.map((r) => r.label)).toEqual(['scroll up']);
  });

  it('a call written as text asks, and its yes covers that call only', async () => {
    const s = newSession();
    await turn(s, [OPEN]);
    const inText = `<tool_call>${JSON.stringify({ name: BROWSER_TOOL, arguments: BUY })}</tool_call>`;
    const { asked, results } = await turn(s, [{ content: inText }]);
    expect(asked.map((r) => r.reason)).toEqual([RECOVERED_REASON]);
    expect(results[0].output).toContain('Clicked button "Buy"');
    expect(s.browser?.allows(SITE)).toBe(false);
  });

  it('what can’t go ahead is said without a question', async () => {
    fakeChrome({ [SHOP]: { lines: [page.field(1, 'Password', { secret: 'password' })] } });
    const { asked, results } = await turn(newSession(), [
      OPEN,
      { action: 'type', element: 1, text: 'hunter2' },
      { action: 'click', element: 7 },
      { action: 'open', url: 'http://10.0.0.1/' },
    ]);
    expect(asked).toEqual([]);
    expect(results.map((r) => r.summary)).toEqual([SITE, 'refused', 'invalid call', 'refused']);
    expect(results[1].output).toContain('Ask the user to fill it in themselves');
  });
});

describe('the yes lives as long as the conversation', { timeout: 60_000 }, () => {
  beforeEach(() => {
    chrome = fakeChrome(shop);
  });

  it('through /code and /chat, with its pages', async () => {
    const s = newSession();
    await turn(s, [OPEN, BUY]);
    const code = switchMode(s, 'code');
    open.push(code);
    code.auto = true;
    expect(code.browser).toBe(s.browser);
    expect(code.browser?.allows(SITE)).toBe(true);
    expect(await code.browser?.run({ action: 'look' }, lookOnly)).toMatchObject({ summary: SITE });
  });

  it('and no longer: not past /clear, and not in another conversation', async () => {
    const s = newSession();
    await turn(s, [OPEN, BUY]);
    expect(newSession().browser?.allows(SITE)).toBe(false);
    s.clear();
    expect(s.browser?.allows(SITE)).toBe(false);
    await vi.waitFor(() => expect(chrome.sent('Target.closeTarget')).toHaveLength(1), 10_000);
    expect((await turn(s, [{ action: 'look' }])).results[0].output).toContain('No page is open');
  });

  it('and is not saved', async () => {
    const s = newSession();
    await turn(s, [OPEN, BUY]);
    s.close();
    await vi.waitFor(() => expect(s.browser?.allows(SITE)).toBe(false));
  });
});
const lookOnly = { signal: new AbortController().signal, canSeeImages: async () => false };

describe('who has the browser tool', () => {
  const tool = (mode: Mode) => toolsFor(mode, testConfig()).find((t) => t.name === BROWSER_TOOL);
  const prefix = (s: Session) => ({ system: s.frozenPrefix.system, tools: JSON.stringify(s.tools.map(toOllamaTool)) });

  it('chat, and code behind tool_search', () => {
    expect(tool('chat')?.tier).not.toBe('extra');
    expect(tool('code')?.tier).toBe('extra');
    expect(tool('ask')).toBeUndefined();
    expect(tool('work')).toBeUndefined();
  });

  it.each(['chat', 'code'] as const)(
    'in %s mode it adds its guide and itself to the prefix, and nothing else',
    (mode) => {
      const [s, plain] = [newSession({ mode }), newSession({ mode, browser: false })];
      expect(plain.tools.map((t) => t.name)).not.toContain(BROWSER_TOOL);
      expect(s.tools.filter((t) => t.name !== BROWSER_TOOL).map(toOllamaTool)).toEqual(plain.tools.map(toOllamaTool));
      const added =
        mode === 'chat'
          ? [`${BROWSER_GUIDE}\n\n`]
          : [`## Web pages in a browser\n${BROWSER_GUIDE}\n\n`, '- browser: Use web pages in a browser window.\n'];
      let { system } = s.frozenPrefix;
      for (const text of added) {
        expect(system).toContain(text);
        system = system.replace(text, '');
      }
      expect(system).toBe(plain.frozenPrefix.system);
    },
  );

  it.each([
    ['on Linux', () => runningOn('linux')],
    ['in quail web', () => void (at.surface = 'web')],
  ])('nobody %s, where the prefix is as it was without the tool', (_, move) => {
    for (const mode of ['chat', 'code'] as const) {
      const without = prefix(newSession({ mode, browser: false }));
      move();
      const there = newSession({ mode });
      expect(there.tools.map((t) => t.name)).not.toContain(BROWSER_TOOL);
      expect(there.frozenPrefix.system).not.toContain('- browser:');
      runningOn('darwin');
      at.surface = 'terminal';
      expect(prefix(newSession({ mode, browser: false }))).toEqual(without);
    }
  });

  it('no subagent, whatever its file lists', async () => {
    chrome = fakeChrome(shop);
    mkdirSync(agentsDir(), { recursive: true });
    const file = join(agentsDir(), 'surfer.md');
    writeFileSync(file, '---\nname: surfer\ndescription: surfs\ntools: read_file, browser\n---\nSurf.\n');
    try {
      const task = { name: 'task', arguments: { agent: 'surfer', task: 'open the shop' } };
      await turn(newSession({ mode: 'code' }), [
        { tool_calls: [{ function: task }] },
        OPEN,
        { content: 'I could not.' },
      ]);
      const answers = model.requests.map((r) => (r.messages as { content: string }[]).at(-1)?.content);
      expect(answers).toContain("browser isn't available to this agent. Use: read_file.");
      expect(chrome.sent()).toEqual([]);
    } finally {
      rmSync(file);
    }
  });

  it('not a session in plan mode', () => {
    const s = newSession({ mode: 'code' });
    s.planMode = true;
    expect(s.visibleTools().map((t) => t.name)).not.toContain(BROWSER_TOOL);
  });
});

describe('the profile folder, where its sign-ins are', () => {
  it('is a secret location for every other tool', () => {
    const cookies = join(browserDir(), 'Default', 'Cookies');
    expect(secretPathReason(cookies, cwd)).toContain("the sign-ins of quail's browser");
    expect(sensitiveTextReason(`cat '${cookies}'`)).toBeTruthy();
    expect(sensitiveTextReason('cat ~/.local/share/quail/browser/Default/Cookies')).toBeTruthy();
  });
});

describe('the call', () => {
  it('is safe when it sends the page nothing, else a network call', () => {
    const risks = ['open', 'click', 'type', 'key', 'back', 'look', 'scroll', 'console', 'screenshot', 'close'].map(
      (action) => browserRisk({ action }),
    );
    expect(risks).toEqual([...Array(5).fill('network'), ...Array(5).fill('safe')]);
  });

  it('forgives an element number where none belongs, and one that names none', () => {
    expect(fixBrowserArgs({ action: 'open', url: SHOP, element: 0 })).toEqual({ action: 'open', url: SHOP });
    expect(fixBrowserArgs({ action: 'type', element: 0, text: 'a' })).toEqual({ action: 'type', text: 'a' });
    expect(fixBrowserArgs({ action: 'click', element: 4 })).toEqual({ action: 'click', element: 4 });
    expect(fixBrowserArgs({ action: 'look', element: 4 })).toEqual({ action: 'look' });
  });

  it('is named by what it does', () => {
    const label = (a: BrowserCall) => browserLabel(a, new Browser());
    expect(label({ action: 'open', url: 'example.com' })).toBe('open https://example.com');
    expect(label({ action: 'click', element: 4 })).toBe('click element 4');
    expect(label({ action: 'type', text: 'hats\n' })).toMatch(/^type "hats.*" into the focused field/);
    expect(label({ action: 'key', keys: 'cmd+a' })).toBe('press cmd+a');
    expect(label({ action: 'scroll', direction: 'up' })).toBe('scroll up');
    expect(label({ action: 'console' })).toBe("read the page's errors");
  });

  it('has a schema of flat, optional arguments', () => {
    const { properties, required } = toOllamaTool(browserTool(new Browser())).function.parameters as {
      properties: object;
      required: string[];
    };
    expect(Object.keys(properties)).toEqual(['action', 'url', 'element', 'text', 'keys', 'direction']);
    expect(required).toEqual(['action']);
  });
});
