import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { render, renderToString } from 'ink';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { type AgentEvent, type ApprovalRequest, Session } from '../src/agent/session';
import { runHeadless } from '../src/cli/headless';
import { sessionsCommand } from '../src/cli/sessions';
import { type Config, DEFAULTS } from '../src/config';
import { inPlainSight } from '../src/engine/host';
import { SessionHub } from '../src/engine/hub';
import type { Frame } from '../src/engine/protocol/frames';
import { markdownToHtml } from '../src/interaction/share';
import { quietWebLink, setLinks, webLink } from '../src/links';
import * as store from '../src/store/db';
import { runCommandTool } from '../src/tools/shell';
import { Approval } from '../src/ui/approval';
import { terminalTitle } from '../src/ui/chrome';
import { Notice, Select, ToolLine, UserMessage } from '../src/ui/components';
import { Header } from '../src/ui/header';
import { renderMarkdown } from '../src/ui/markdown';
import { lastToolOutput } from '../src/ui/transcript';
import { displaySafe, writtenOut } from '../src/util/text';
import { Markdown } from '../web/src/markdown';
import { FakeOllama } from './fake-ollama';
import { inTerminal } from './terminal-harness';

/*
 * Characters that would act on a terminal, or turn the reading direction round, wherever the model or a page can put
 * them: typed raw, or as a Markdown reference that becomes the character only when the answer is parsed. The strings
 * are compared by what is left in them, written as escapes, so a failure never prints a live one.
 */

const ESC = '&#27;';
const BEL = '&#x7;';
const REVERSED = '\u202E';
/** Colour, which a terminal may be sent, and the links quail draws itself. */
const OWN = /\x1b\[[0-9;:]*m|\x1b\]8;;(?:https:\/\/quail\.test\/[\w/]*)?\x07/g;
/** What is left in `text` that a terminal would act on, as code points. */
const acts = (text: string) =>
  [...text.replace(OWN, '')].filter((c) => /[\x00-\x09\x0b-\x1f\x7f-\x9f]/.test(c)).map((c) => c.charCodeAt(0));
const plain = (text: string) => text.replace(OWN, '');
const turns = (text: string) => /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/.test(text);

afterEach(() => {
  setLinks('off');
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('an answer in the terminal', () => {
  const hostile = `one${ESC}]0;name${BEL}${ESC}]8;;https://other.test/${BEL}two${ESC}[2Jthree&#13;four&#8;&#x9b;5A&#155;`;

  it.each([
    ['a paragraph', hostile],
    ['bold, italic and struck words', `**${hostile}** *${hostile}* ~~${hostile}~~`],
    ['a heading', `# ${hostile}\n\n## ${hostile}\n\n### ${hostile}`],
    ['a list', `- ${hostile}\n- [ ] ${hostile}\n\n1. ${hostile}`],
    ['a quote', `> ${hostile}`],
    ['a table', `| ${hostile} | b |\n|---|---|\n| ${hostile} | ${hostile} |`],
    ['code', `\`${hostile}\`\n\n\`\`\`js${ESC}\n${hostile}\n\`\`\`\n\n    ${hostile}`],
    ['a link', `[${hostile}](https://quail.test/${hostile} "${hostile}") <https://quail.test/${ESC}>`],
    ['a link defined below', `[${hostile}][d]\n\n[d]: https://quail.test/${ESC}`],
    ['an image', `![${hostile}](https://quail.test/${ESC})`],
    ['HTML', `<b title="${ESC}">${hostile}</b>\n\n<div>${hostile}</div>`],
    ['math', `$${hostile}$ and\n\n$$\n${hostile}\n$$`],
    ['an escaped character', `\\*${hostile}\\*`],
  ])('has nothing in it the terminal acts on: %s', (_, answer) => {
    expect(acts(renderMarkdown(answer, 100))).toEqual([]);
  });

  it('has nothing the pieces of it make together', () => {
    // Each piece is harmless alone: a list item draws its words with no colour between them to part the pieces.
    expect(acts(renderMarkdown(`- ${ESC}\\]0;name${BEL}rest`, 100))).toEqual([]);
    expect(plain(renderMarkdown(`- ${ESC}\\]0;name${BEL}rest`, 100))).toContain(']0;namerest');
  });

  it('keeps the words around them, its line breaks and its own links', () => {
    expect(plain(renderMarkdown(`before ${ESC}[2Jafter\n\nnext`, 100))).toBe('before after\n\nnext');
    setLinks('on');
    const cited = renderMarkdown('Fact [1].', 100, { sources: [{ url: 'https://quail.test/a', title: 'A' }] });
    expect(cited).toContain('\x1b]8;;https://quail.test/a\x07');
  });

  it('shows a link’s words and address in the order they are written', () => {
    for (const address of [`https://quail.test/${REVERSED}gpj.exe`, 'https://quail.test/&#x202e;gpj.exe'])
      expect(turns(renderMarkdown(`${address} [${address}](https://quail.test/a) [**${address}**](x)`, 200))).toBe(
        false,
      );
  });
});

describe('displaySafe', () => {
  it('leaves only line breaks, tabs and colour', () => {
    expect(displaySafe('a\tb\n\x1b[1;31mred\x1b[0m')).toBe('a\tb\n\x1b[1;31mred\x1b[0m');
    expect(displaySafe('a\x1b[2J\x1b[3Ab\x1b(Bc\x9b2Jd')).toBe('abcd');
    expect(displaySafe('a\rb\x08c\x07d\x7fe\x00f')).toBe('abcdef');
    expect(displaySafe('a\x1bcb\x1b')).toBe('acb');
  });

  it('is as safe on a text that comes in pieces, wherever it is cut', () => {
    const whole = 'a\x1b]0;name\x07b\x1b[2Jc\x9d0;name\x9cd\x1b[31me';
    for (let at = 0; at <= whole.length; at++) {
      const shown = displaySafe(whole.slice(0, at)) + displaySafe(whole.slice(at));
      expect(acts(shown), `cut at ${at}`).toEqual([]);
    }
  });
});

describe('titles, notices, tool rows and /output', () => {
  const raw = `one\x1b]0;name\x07 \x1b]8;;https://other.test/\x07two\x1b]8;;\x07\x9d0;name\x9c three`;
  const drawn = (el: ReturnType<typeof createElement>) => renderToString(el, { columns: 120 });

  it('a conversation’s title, its folder and the list it is picked from', () => {
    const session = { title: raw, cwd: `/tmp/${raw}`, gitBranch: 'main' } as unknown as Session;
    expect(acts(drawn(createElement(Header, { session, columns: 120 })))).toEqual([]);
    const items = [{ label: raw, value: 1, hint: raw, detail: raw }];
    const list = createElement(Select<number>, { title: raw, items, onSelect: () => {}, onCancel: () => {} });
    expect(acts(drawn(list))).toEqual([]);
  });

  it('the window’s own title', () => {
    expect(acts(terminalTitle('/tmp/a\x9c\x1b]b\x07', { busy: false, waiting: false }))).toEqual([]);
  });

  it('a message, a notice and a tool row', () => {
    expect(acts(drawn(createElement(UserMessage, { text: raw })))).toEqual([]);
    expect(acts(drawn(createElement(Notice, { text: raw, tone: 'warn' })))).toEqual([]);
    const result = { output: raw, summary: raw };
    const row = { name: 'run_command', label: raw, risk: 'exec' as const, result, ms: 1, expanded: true };
    expect(acts(drawn(createElement(ToolLine, row)))).toEqual([]);
  });

  it('/output, the label over it too', () => {
    const item = { id: 1, kind: 'tool', name: 'run_command', label: raw, risk: 'exec', ms: 1 } as const;
    const out = lastToolOutput([{ ...item, result: { output: raw } }]);
    expect(acts('rendered' in out ? out.rendered : 'nothing')).toEqual([]);
  });

  it('an address with such a character in it is not linked, nor written out', () => {
    for (const mode of ['on', 'off'] as const) {
      setLinks(mode);
      for (const c of ['\x9c', '\x07', REVERSED]) {
        expect(webLink(`https://quail.test/${c}x`, 'words')).toBe('words');
        expect(quietWebLink(`https://quail.test/${c}x`, '[1]')).toBe('[1]');
      }
    }
  });
});

describe('outside the app', () => {
  const fake = new FakeOllama();
  let root = '';
  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'quail-controls-')));
    await fake.start();
  });
  afterAll(() => fake.close());

  function testConfig(): Config {
    const models = Object.fromEntries(Object.keys(DEFAULTS.models).map((k) => [k, 'small'])) as Config['models'];
    const memory = { capture: 'off' as const, remote: '' };
    return { ...structuredClone(DEFAULTS), host: fake.host, grounding: 'off', checkpoints: false, models, memory };
  }

  /** What `quail -p` writes to stdout and stderr when each is a terminal, or a pipe. */
  async function printed(isTTY: boolean, format: 'text' | 'json' | 'stream-json', events: AgentEvent[]) {
    const out: string[] = [];
    for (const stream of [process.stdout, process.stderr]) {
      vi.spyOn(stream, 'write').mockImplementation((chunk) => out.push(String(chunk)) > 0);
      const was = stream.isTTY;
      stream.isTTY = isTTY;
      restore.push(() => {
        stream.isTTY = was;
      });
    }
    const session = new Session({
      config: testConfig(),
      cwd: root,
      mode: 'ask',
      model: 'small',
      tools: [],
      systemPrompt: () => 'x',
    });
    session.run = async function* () {
      yield* events;
    } as typeof session.run;
    await runHeadless(session, { text: 'hello' }, format);
    return out.join('');
  }
  const restore: (() => void)[] = [];
  afterEach(() => {
    for (const undo of restore.splice(0)) undo();
  });

  const pieces = ['one\x1b', ']0;name\x07two', '\x1b[2', 'Jthree\x9b2J'];
  const events = pieces.map((text) => ({ type: 'text', text }) as AgentEvent);
  const notice = { type: 'notice', text: 'why \x1b]0;name\x07' } as AgentEvent;

  it('quail -p writes a terminal nothing it would act on, though a sequence comes in pieces', async () => {
    const shown = await printed(true, 'text', [...events, notice]);
    expect(acts(shown)).toEqual([]);
    expect(shown).toContain('two');
    expect(acts(await printed(true, 'stream-json', events))).toEqual([]);
  });

  it('quail -p gives a pipe the answer as the model wrote it', async () => {
    expect((await printed(false, 'text', events)).includes(pieces.join(''))).toBe(true);
  });

  it('quail sessions lists a title and a description that way', async () => {
    vi.stubEnv('QUAIL_DATA_DIR', root);
    vi.stubEnv('QUAIL_DB', join(root, 'list.db'));
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line) => void lines.push(String(line)));
    vi.spyOn(store, 'describeSessions').mockReturnValue([
      {
        id: 'abcdef0123',
        mode: 'chat',
        title: `a\x1b]0;name\x07${REVERSED}b`,
        updated: Date.now(),
        cwd: root,
        description: 'c\x9b2Jd',
      },
    ] as never);
    await sessionsCommand(testConfig(), { rest: ['list'], values: {} } as never);
    expect(acts(lines.join('\n'))).toEqual([]);
    expect(lines.join('\n')).toContain('ab');
    expect(turns(lines.join('\n'))).toBe(false);
  });

  it('an approval sent to the page has its hidden characters written out, and the command to edit as it is', async () => {
    vi.stubEnv('QUAIL_CONFIG_DIR', join(root, 'config'));
    vi.stubEnv('QUAIL_DATA_DIR', root);
    vi.stubEnv('QUAIL_DB', join(root, 'hub.db'));
    const command = `echo a\x1b]0; echo b\x07 ${REVERSED}txt.sh`;
    fake.script.push(
      { tool_calls: [{ function: { name: 'run_command', arguments: { command } } }] },
      { content: 'ok' },
    );
    const frames: Frame[] = [];
    const hub = new SessionHub({ config: testConfig(), roots: [root] });
    const conn = hub.attach({ send: (f) => frames.push(f) });
    let n = 0;
    const call = async (method: string, params: object) => {
      const requestId = `r${++n}`;
      await conn.handle({ kind: 'request', requestId, method, params } as never);
      const reply = frames.find((f) => f.kind === 'reply' && f.requestId === requestId);
      return (reply as { result?: Record<string, string> }).result ?? {};
    };
    const { sessionId } = await call('session.open', { cwd: root, mode: 'code' });
    await call('turn.submit', { sessionId, text: 'go' });
    const asked = await vi.waitFor(
      () => {
        const found = frames.flatMap((f) =>
          f.kind === 'event' && f.controller?.kind === 'approval.requested' ? [f.controller] : [],
        )[0];
        if (!found) throw new Error('no approval yet');
        return found;
      },
      { timeout: 15_000 },
    );
    expect(asked.label).toBe('echo a\\u001b]0; echo b\\u0007 \\u202etxt.sh');
    expect(asked.command === command).toBe(true);
    await call('decision.answer', { sessionId, decisionId: asked.decisionId, answer: 'no' });
    await hub.closeAll();
  }, 30_000);
});

describe('an approval frame', () => {
  const hidden = `npm x\x1b]0;y\x07${REVERSED}z`;
  const shown = 'npm x\\u001b]0;y\\u0007\\u202ez';

  it('writes out every part a card shows in words, what a grant would allow too', () => {
    const words = { label: hidden, preview: hidden, reason: hidden, rule: hidden, rerunPrefix: hidden };
    const card = { tool: 'run_command', ...words, command: hidden };
    expect(inPlainSight(card)).toEqual({
      tool: 'run_command',
      label: shown,
      preview: shown,
      reason: shown,
      rule: shown,
      rerunPrefix: shown,
      command: hidden,
    });
  });

  it('leaves a plan as it was written, and adds no part that was not there', () => {
    const plan = { tool: 'exit_plan', label: 'plan', preview: 'مرحبا\u200F (1)' };
    expect(inPlainSight(plan)).toStrictEqual(plan);
  });
});

describe('writtenOut', () => {
  it('writes what can’t be seen as an escape, so a command shows all of itself', () => {
    expect(writtenOut('rm a\x1b]0; rm b\x07')).toBe('rm a\\u001b]0; rm b\\u0007');
    expect(writtenOut(`a${REVERSED}b\u200Bc\u2028d\x9b`)).toBe('a\\u202eb\\u200bc\\u2028d\\u009b');
  });

  it('leaves ordinary text alone: line breaks, tabs, emoji, Persian and Arabic', () => {
    for (const text of ['a\n\tb', '👩‍💻 ❤️', 'می‌خواهم', 'مرحبا (١)']) expect(writtenOut(text)).toBe(text);
    expect(writtenOut('a\r\nb')).toBe('a\nb');
  });
});

describe('the terminal’s approval card', () => {
  /** The card as it is first drawn. */
  async function card(over: Partial<ApprovalRequest>): Promise<string> {
    const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
    Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin });
    const stdout = new PassThrough() as unknown as NodeJS.WriteStream;
    Object.assign(stdout, { columns: 160, rows: 40 });
    let all = '';
    stdout.on('data', (chunk) => {
      all += String(chunk);
    });
    const req: ApprovalRequest = { tool: runCommandTool, label: '', args: {}, risk: 'exec', ...over };
    const el = createElement(Approval, { req, onAnswer: () => {}, autoAvailable: true, auto: false });
    const app = render(el, { stdin, stdout, debug: true, patchConsole: false });
    await new Promise((r) => setTimeout(r, 50));
    app.unmount();
    return all;
  }

  it('shows the whole command, with what can’t be seen written out', async () => {
    const shown = await card({ args: { command: `echo a\x1b]0; echo b\x07 ${REVERSED}txt.sh` } });
    expect(shown.includes('$ echo a\\u001b]0; echo b\\u0007 \\u202etxt.sh')).toBe(true);
    expect(turns(shown)).toBe(false);
  });

  it('and the same in a change, a label and a reason', async () => {
    const tool = { ...runCommandTool, name: 'edit_file' };
    const hidden = (word: string) => `${word}\x1b]0;y\x07${REVERSED}z`;
    const shown = await card({
      tool,
      label: hidden('label'),
      preview: `  1 + ${hidden('change')}`,
      reason: hidden('reason'),
    });
    for (const word of ['label', 'change', 'reason'])
      expect(shown.includes(`${word}\\u001b]0;y\\u0007\\u202ez`), word).toBe(true);
    expect(turns(shown)).toBe(false);
  });
});

describe('the page and the share export', () => {
  const page = (text: string) => renderToStaticMarkup(createElement(Markdown, { text }));

  it.each([
    ['typed raw', `https://quail.test/${REVERSED}gpj.exe`],
    ['as a reference', 'https://quail.test/&#x202e;gpj.exe'],
  ])('show a link’s words and address in the order they are written: %s', (_, address) => {
    for (const text of [
      `<${address}>`,
      address,
      `[${address}](https://quail.test/a)`,
      `[**${address}**](https://quail.test/a)`,
    ])
      for (const html of [page(text), markdownToHtml(text)]) {
        expect(turns(html), text).toBe(false);
        expect(html).toContain('gpj.exe');
      }
  });
});

/* The real emulator in a hidden Electron window (test/terminal-harness.ts): nothing here can reach a clipboard. */
describe.runIf(process.platform === 'darwin')('in a terminal', () => {
  it('an answer shows all its words where they stand', async () => {
    const answer = [`up${ESC}[2A&#13;OVER`, `clear${ESC}[2J${ESC}[H`, `- hide${ESC}\\]0;shown`, `reset${ESC}c`].join(
      '\n\n',
    );
    const screen = await inTerminal(`
      emu.write('first line\\r\\nsecond line\\r\\n');
      emu.write(${JSON.stringify(renderMarkdown(answer, 60).replaceAll('\n', '\r\n'))});
      emu.write('\\r\\nlast line');
      await wait();
      return emu.text().screen.filter(Boolean);
    `);
    expect(screen).toEqual(['first line', 'second line', 'upOVER', 'clear', '• hide]0;shown', 'resetc', 'last line']);
  }, 60_000);
});
