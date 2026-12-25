import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';
import chalk from 'chalk';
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
import type { Block } from '../src/interaction/blocks';
import { callLabel, unseenNote } from '../src/interaction/calllabel';
import { diffLineKind } from '../src/interaction/changepreview';
import { markdownToHtml } from '../src/interaction/share';
import { quietWebLink, setLinks, webLink } from '../src/links';
import * as store from '../src/store/db';
import { editFileTool, writeFileTool } from '../src/tools/edit';
import { exitPlanTool } from '../src/tools/plan';
import { runCommandTool } from '../src/tools/shell';
import { Approval } from '../src/ui/approval';
import { terminalTitle, waitingWords } from '../src/ui/chrome';
import { Notice, Select, ToolLine, UserMessage } from '../src/ui/components';
import { renderDiff } from '../src/ui/diffview';
import { Header } from '../src/ui/header';
import { renderMarkdown } from '../src/ui/markdown';
import { lastToolOutput } from '../src/ui/transcript';
import { APPROVAL_GRACE_MS } from '../src/ui/typeahead';
import { displaySafe, inOneLine, nameInOneLine, writtenOut } from '../src/util/text';
import { draftWords } from '../web/src/activity';
import { Markdown } from '../web/src/markdown';
import { turnChanges } from '../web/src/steps';
import { Preview } from '../web/src/views/ApprovalCard';
import { DiffBody } from '../web/src/views/Diff';
import { Transcript } from '../web/src/views/Transcript';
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

  it('the notification that quail waits for an answer', () => {
    const words = (tool: string, label: string) => waitingWords({ tool: { name: tool }, label });
    expect(words('run_command', 'echo \u202egpj.exe\nrm b')).toBe('Run echo \\u202egpj.exe\\nrm b');
    expect(words('exit_plan', '')).not.toMatch(/\s$/);
  });

  it('a message, a notice and a tool row', () => {
    expect(acts(drawn(createElement(UserMessage, { text: raw })))).toEqual([]);
    expect(acts(drawn(createElement(Notice, { text: raw, tone: 'warn' })))).toEqual([]);
    const result = { output: raw, summary: raw };
    const row = { name: 'run_command', label: raw, risk: 'exec' as const, result, ms: 1, expanded: true };
    expect(acts(drawn(createElement(ToolLine, row)))).toEqual([]);
    // The model can call a tool that doesn't exist, by any name.
    expect(acts(drawn(createElement(ToolLine, { ...row, name: raw })))).toEqual([]);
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

  it('quail -p names a tool that doesn’t exist on the line of its call', async () => {
    const result = { output: 'unknown tool', summary: 'unknown tool', isError: true };
    const call = { type: 'tool_end', id: '1', name: 'a\u2067\n● b', label: '', result, ms: 1 } as unknown as AgentEvent;
    const shown = await printed(true, 'text', [call]);
    expect(plain(shown)).toContain('● a ● b  → unknown tool');
  });

  it('quail -p writes a terminal nothing it would act on, though a sequence comes in pieces', async () => {
    const shown = await printed(true, 'text', [...events, notice]);
    expect(acts(shown)).toEqual([]);
    expect(shown).toContain('two');
    expect(acts(await printed(true, 'stream-json', events))).toEqual([]);
  });

  it('quail -p shows the whole command it ran or skipped, as a card does', async () => {
    const call = { id: 'c', name: 'run_command', label: `echo a\x1b]0; echo b\x07`, risk: 'exec' };
    const ran = {
      type: 'tool_end',
      ...call,
      ms: 1,
      result: { output: '', summary: 'exit 0' },
    } as unknown as AgentEvent;
    const result = { output: 'Denied', summary: 'declined', isError: true };
    const skipped = { type: 'tool_end', ...call, ms: 1, result } as unknown as AgentEvent;
    const shown = plain(await printed(true, 'text', [ran, skipped]));
    expect(shown.includes('● run_command echo a\\u001b]0; echo b\\u0007 → exit 0')).toBe(true);
    // Its own line, then one for the call that was skipped and one that says why.
    expect(shown.split('echo a\\u001b]0; echo b\\u0007')).toHaveLength(4);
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

  /** What the page is sent when the model calls `name`, which is then declined. */
  async function askedOnPage(name: string, args: Record<string, unknown>) {
    vi.stubEnv('QUAIL_CONFIG_DIR', join(root, 'config'));
    vi.stubEnv('QUAIL_DATA_DIR', root);
    vi.stubEnv('QUAIL_DB', join(root, 'hub.db'));
    await fake.idle();
    fake.reset();
    fake.script.push({ tool_calls: [{ function: { name, arguments: args } }] }, { content: 'ok' });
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
        if (!found) throw new Error('nothing asked yet');
        return found;
      },
      { timeout: 15_000 },
    );
    await call('decision.answer', { sessionId, decisionId: asked.decisionId, answer: 'no' });
    await hub.closeAll();
    return asked;
  }

  it('an approval sent to the page has its hidden characters written out, and the command to edit as it is', async () => {
    const command = `echo a\x1b]0; echo b\x07 ${REVERSED}txt.sh`;
    const asked = await askedOnPage('run_command', { command });
    expect(asked.label).toBe('echo a\\u001b]0; echo b\\u0007 \\u202etxt.sh');
    expect(asked.command === command).toBe(true);
  }, 30_000);

  it('a question sent to the page has no reversal in its words or its options, and Arabic as it was written', async () => {
    const options = [`SQLite${REVERSED}x`, 'بوستغريس (١)'];
    const asked = await askedOnPage('ask_user', { question: `Which ${REVERSED}database? أيّ قاعدة؟`, options });
    expect(asked.question).toEqual({
      text: 'Which database? أيّ قاعدة؟',
      options: ['SQLitex', 'بوستغريس (١)'],
    });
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

  it('writes out what can’t be seen in a plan, as in other prose, and adds no part that was not there', () => {
    const plan = (preview: string) => ({ tool: 'exit_plan', label: 'plan', preview });
    const prose = '1. می\u200Cخواهم 👩\u200D💻\n2. 10\u00A0km `&#27;`\n';
    expect(inPlainSight(plan(prose))).toStrictEqual(plan(prose));
    expect(inPlainSight(plan(`1. ${hidden}\r\n2. b\u200Bc`)).preview).toBe(`1. ${shown}\n2. b\\u200bc`);
  });
});

describe('the row of a call that ran', () => {
  const command = `echo a\x1b]0; echo b\x07 ${REVERSED}txt.sh`;
  const shown = 'echo a\\u001b]0; echo b\\u0007 \\u202etxt.sh';
  const row = (name: string, label: string, over: object = {}): Block =>
    ({ id: 'a', kind: 'tool', turnId: 't', callId: 'c', name, label, risk: 'exec', state: 'done', ...over }) as Block;
  /** The page's transcript, with every line open that a test can open. */
  const page = (mode: string, blocks: Block[], live = false) =>
    renderToStaticMarkup(createElement(Transcript, { blocks, mode, live, onAnswer: async () => true }));

  it('in the terminal shows the whole command, as its card did', () => {
    const result = { output: 'done', summary: 'exit 0' };
    const line = { name: 'run_command', label: command, risk: 'exec' as const };
    for (const el of [
      createElement(ToolLine, { ...line, result, ms: 1, width: 160 }),
      createElement(ToolLine, { ...line, running: true, width: 160 }),
    ])
      expect(plain(renderToString(el, { columns: 160 })).includes(shown)).toBe(true);
    const out = lastToolOutput([{ ...line, id: 1, kind: 'tool', ms: 1, result }]);
    expect(plain('rendered' in out ? out.rendered : '').includes(shown)).toBe(true);
  });

  it('on the page shows the whole command, as its card did', () => {
    for (const mode of ['work', 'code'])
      for (const state of ['running', 'done', 'error'] as const) {
        const blocks = [row('run_command', command, { state, summary: `exit 1 ${REVERSED}x`, progress: command })];
        const html = page(mode, blocks, state === 'running');
        expect(turns(html), `${mode} ${state}`).toBe(false);
      }
    expect(page('work', [row('run_command', command)])).toContain(shown);
    expect(callLabel('run_command', command)).toBe(shown);
  });

  it('writes out the name of a file that was changed, so it reads as its card did', () => {
    const name = `note${REVERSED}txt.sh`;
    expect(callLabel('edit_file', name)).toBe('note\\u202etxt.sh');
    expect(callLabel('write_file', name)).toBe('note\\u202etxt.sh');
    // On the line the card that asked had it on.
    expect(callLabel('write_file', 'a\nb\tc.ts')).toBe('a\\nb\\tc.ts');
    const [change] = turnChanges([row('edit_file', name, { summary: '+1 −1' })] as never);
    // The name is written out; the path stays the file's own, since the chip opens its changes by it.
    expect(change.name).toBe('note\\u202etxt.sh');
    expect(change.path === name).toBe(true);
    expect(turns(draftWords({ name: 'write_file', label: name }))).toBe(false);
  });

  it('leaves the marks out of any other row, and Arabic as it was written', () => {
    expect(callLabel('web_search', `gulls ${REVERSED}snrut`)).toBe('gulls snrut');
    expect(callLabel('web_search', 'طيور النورس (١)')).toBe('طيور النورس (١)');
    expect(turns(page('work', [row('web_search', `gulls ${REVERSED}snrut`)]))).toBe(false);
  });
});

describe('the Changes pane', () => {
  it('writes out what can’t be seen in a path or a line, as /diff does', () => {
    const patch = `diff --git a/x${REVERSED}.txt b/x${REVERSED}.txt\n--- a/x${REVERSED}.txt\n+++ b/x${REVERSED}.txt\n@@ -1 +1 @@\n-a\u200Bb\n+👩\u200D💻${REVERSED}c\r\n`;
    const drawn = renderToStaticMarkup(
      createElement(DiffBody, { reply: { heading: 'h', patch, truncated: false } as never }),
    );
    const words = drawn.replace(/ data-diff-path="[^"]*"/g, '').replace(/<[^>]*>/g, '');
    for (const part of ['x\\u202e.txt', '-a\\u200bb', '+👩\u200D💻\\u202ec']) expect(words).toContain(part);
    expect(words).not.toContain('\\u000d');
    expect(turns(words)).toBe(false);
  });
});

describe('a name among quail’s own words', () => {
  const NARROW_SPACE = '\u202f';
  const ordinary = [
    `Screenshot 2026-12-24 at 9.38.27${NARROW_SPACE}PM.png`,
    '❤️ 👩‍👩‍👧.jpg',
    'می\u200cخواهم.md',
    'שלום',
  ];

  it('stays as its owner wrote it, on one line', () => {
    for (const name of ordinary) expect(nameInOneLine(name)).toBe(name);
    expect(nameInOneLine(`a${REVERSED}b\r\n\tc\u200bd`)).toBe('a\\u202eb\\u000d\\n\\tc\\u200bd');
  });

  it('is written out in full where it is what the owner allows', () => {
    expect(inOneLine(ordinary[0])).toBe('Screenshot 2026-12-24 at 9.38.27\\u202fPM.png');
  });

  it('stays so in /diff and in the dialog for a changed file', () => {
    for (const name of ordinary) {
      const patch = `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n-one\n+two`;
      expect(stripVTControlCharacters(renderDiff(patch))).toContain(`▍ ${name}`);
    }
  });
});

describe('writtenOut', () => {
  it('writes what can’t be seen as an escape, so a command shows all of itself', () => {
    expect(writtenOut('rm a\x1b]0; rm b\x07')).toBe('rm a\\u001b]0; rm b\\u0007');
    expect(writtenOut(`a${REVERSED}b\u200Bc\u2028d\x9b`)).toBe('a\\u202eb\\u200bc\\u2028d\\u009b');
  });

  it('leaves ordinary text alone: line breaks, tabs, emoji and Arabic', () => {
    for (const text of ['a\n\tb', '👩 ❤', 'é e\u0301', 'مرحبا (١)']) expect(writtenOut(text)).toBe(text);
  });

  it('writes a carriage return out of a command, which a shell passes on, and reads it as a line break in prose', () => {
    expect(writtenOut('echo a\r\necho b\r')).toBe('echo a\\u000d\necho b\\u000d');
    expect(writtenOut('a\r\nb', { prose: true })).toBe('a\nb');
    expect(unseenNote('echo a\r\necho b')).toContain('\\u000d');
  });

  it('writes a space out that no shell splits a command at, and the sign for an object, but not in prose', () => {
    const spaces = [0xa0, 0x1680, 0x2000, 0x2002, 0x2009, 0x200a, 0x202f, 0x205f, 0x3000, 0xfffc];
    for (const code of spaces) {
      const text = `rm a${String.fromCodePoint(code)}b c`;
      const written = `rm a\\u${code.toString(16).padStart(4, '0')}b c`;
      expect(writtenOut(text), written).toBe(written);
      expect(writtenOut(text, { prose: true }), written).toBe(text);
    }
    expect(unseenNote('rm a\u00A0b c')).toContain('\\u00a0');
  });

  it('knows every character that draws nothing: blank letters, joiners, selectors and tags', () => {
    const blank = [0x3164, 0xffa0, 0x115f, 0x1160, 0x180e, 0x2061, 0x2062, 0x206a, 0x034f, 0x2800, 0xad, 0xfeff];
    const joins = [0x200c, 0x200d, 0xfe00, 0xfe0f];
    for (const code of [...blank, ...joins]) {
      const written = `\\u${code.toString(16).padStart(4, '0')}`;
      expect(writtenOut(`a${String.fromCodePoint(code)}b`), written).toBe(`a${written}b`);
    }
    // Outside the basic plane a character is written with braces, as JavaScript writes it, so its end is plain.
    expect(writtenOut('a\u{E0041}\u{E0100}b')).toBe('a\\u{e0041}\\u{e0100}b');
    expect(writtenOut('a\uD800b')).toBe('a\\ud800b');
  });

  it('writes a joiner out of an emoji or a Persian word too, unless the text is prose', () => {
    expect(writtenOut('👩\u200D💻')).toBe('👩\\u200d💻');
    expect(writtenOut('می\u200Cخواهم')).toBe('می\\u200cخواهم');
    for (const text of ['👩\u200D💻', '👩🏽\u200D💻', '❤\uFE0F', '❤\uFE0F\u200D🔥', 'می\u200Cخواهم'])
      expect(writtenOut(text, { prose: true }), text).toBe(text);
    // One that joins nothing, or stands twice, is no part of a word.
    expect(writtenOut('rm\u200Ca', { prose: true })).toBe('rm\\u200ca');
    expect(writtenOut('❤\uFE0F\uFE0F', { prose: true })).toBe('❤\uFE0F\\ufe0f');
    expect(writtenOut(`a${REVERSED}b\u{E0041}`, { prose: true })).toBe('a\\u202eb\\u{e0041}');
  });

  it('leaves the joiners of Sinhala, Malayalam and the like in prose, where they shape a letter', () => {
    // Sri Lanka in Sinhala, "in Sri Lanka" in Hindi with a joiner shown apart, and a Malayalam word that ends in one.
    for (const text of ['ශ්\u200Dරී', 'क्\u200Cष', 'അവന്\u200D']) {
      expect(writtenOut(text, { prose: true }), text).toBe(text);
      expect(writtenOut(text), text).toMatch(/\\u200[cd]/);
    }
    expect(writtenOut('ශ්\u200D\u200Dරී', { prose: true })).toBe('ශ්\u200D\\u200dරී');
    expect(writtenOut('ශ\u200Dර', { prose: true })).toBe('ශ\\u200dර');
    // "RAM" in Bengali, and a Kannada letter: the joiner comes before the virama.
    for (const text of ['র\u200D্যাম', 'ರ\u200D್ಕ']) expect(writtenOut(text, { prose: true }), text).toBe(text);
  });

  it('leaves the three flags that are made of tags in prose, and no other words in tags', () => {
    const tags = (word: string) => [...word].map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join('');
    const END = '\u{E007F}';
    for (const flag of ['gbeng', 'gbsct', 'gbwls'].map((place) => `🏴${tags(place)}${END}`)) {
      expect(writtenOut(`${flag} won`, { prose: true })).toBe(`${flag} won`);
      expect(writtenOut(flag)).toMatch(/^🏴\\u\{e0067\}/);
    }
    for (const hidden of [`🏴${tags('gbeng')}`, `🏴${tags('run this')}${END}`, `${tags('gbeng')}${END}`])
      expect(writtenOut(hidden, { prose: true })).not.toMatch(/[\u{E0000}-\u{E007F}]/u);
  });
});

/** The terminal's card as it is first drawn, or once `keys` were pressed on it. */
async function terminalCard(over: Partial<ApprovalRequest>, keys = ''): Promise<string> {
  const stdin = new PassThrough() as unknown as NodeJS.ReadStream & PassThrough;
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
  const drawn = (ms: number) => new Promise((r) => setTimeout(r, ms));
  await drawn(50);
  if (keys) {
    await drawn(APPROVAL_GRACE_MS);
    all = '';
    stdin.write(keys);
    await drawn(100);
  }
  app.unmount();
  return all;
}

describe('the terminal’s approval card', () => {
  const card = terminalCard;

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

  it('and in what it says of a command the sandbox stopped: the path, the program and the network', async () => {
    const hidden = (word: string) => `/${word}\x1b]0;y\x07${REVERSED}z`;
    const wrote = await card({ sandboxBlocked: { path: hidden('path'), network: hidden('host') } });
    const started = await card({ sandboxBlocked: { launch: hidden('program') } });
    for (const [word, shown] of [
      ['path', wrote],
      ['host', wrote],
      ['program', started],
    ])
      expect(shown.includes(`/${word}\\u001b]0;y\\u0007\\u202ez`), word).toBe(true);
    expect(turns(wrote + started)).toBe(false);
  });

  it('says in the box a command is edited in which of its characters don’t show', async () => {
    const shown = await card({ args: { command: `echo a\x1b]0;b\x07 ${REVERSED}txt.sh\u200D` } }, 'e');
    expect(acts(shown)).toEqual([]);
    expect(stripVTControlCharacters(shown)).toContain(
      'This command holds characters that don’t show: \\u001b, \\u0007, \\u202e, \\u200d',
    );
    expect(await card({ args: { command: 'echo a' } }, 'e')).not.toContain('don’t show');
  });
});

describe('the card of a change, from the tool’s own preview', () => {
  const level = chalk.level;
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'quail-change-')));
  beforeAll(() => {
    chalk.level = 3;
    writeFileSync(join(cwd, 'a.txt'), 'one\ntwo\n');
  });
  afterAll(() => {
    chalk.level = level;
  });
  const ctx = { cwd, config: structuredClone(DEFAULTS), signal: new AbortController().signal } as never;
  const change = { path: 'a.txt', old_string: 'two', new_string: `${REVERSED}2 👩\u200D💻` };

  it('holds no colour, so the clients read its signs and nothing is written out but what the change holds', async () => {
    const edited = await editFileTool.preview?.(change as never, ctx);
    const written = await writeFileTool.preview?.({ path: 'b.txt', content: 'new\n' }, ctx);
    for (const preview of [edited, written]) expect(preview?.includes('\x1b')).toBe(false);
    const frame = inPlainSight({ tool: 'edit_file', label: 'a.txt', preview: edited });
    const lines = frame.preview?.split('\n') ?? [];
    expect(lines.map(diffLineKind)).toEqual([undefined, 'del', 'add']);
    // The mark is written out; the joiner of an emoji in the text of a file is left as it is.
    expect(lines[2]).toBe('   2 + \\u202e2 👩\u200D💻');
  });

  it('is coloured by its signs in the terminal, with no colour code written out as text', async () => {
    const preview = await editFileTool.preview?.(change as never, ctx);
    const shown = await terminalCard({ tool: editFileTool as never, label: 'a.txt', preview });
    const words = stripVTControlCharacters(shown);
    expect(words).not.toContain('\\u001b');
    expect(words).toContain('   2 - two');
    expect(words).toContain('   2 + \\u202e2');
    const colourOf = (line: string) => /\x1b\[38;2;[\d;]+m(?=[^\x1b]*$)/.exec(shown.slice(0, shown.indexOf(line)))?.[0];
    expect(colourOf('   2 - two')).toBeDefined();
    expect(colourOf('   2 + ')).toBeDefined();
    expect(colourOf('   2 + ')).not.toBe(colourOf('   2 - two'));
  });
});

/** An answer as each surface draws it. */
const surfaces: [string, (text: string) => string][] = [
  ['in the terminal', (text) => renderMarkdown(text, 200).replace(OWN, '')],
  ['on the page', (text) => renderToStaticMarkup(createElement(Markdown, { text }))],
  ['in a shared file', markdownToHtml],
];

describe('the characters an answer names by number', () => {
  /** A control character, or one of the two marks that force an order on what follows. */
  const unfit = (text: string) => /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202D\u202E]/.test(text);

  it.each(surfaces)('are left out when they are controls or force an order, %s', (_, draw) => {
    const hostile = 'one&#27;&#x1b;&#7; &#8238;two&#x202E;&#8237; end&#155;';
    for (const text of [
      hostile,
      `**${hostile}**`,
      `# ${hostile}`,
      `- ${hostile}`,
      `> ${hostile}`,
      `| ${hostile} |\n|---|`,
    ]) {
      expect(unfit(draw(text)), text).toBe(false);
      expect(draw(text), text).toMatch(/one.*two.*end/);
    }
    expect(unfit(draw(`typed \x9b\x07${REVERSED}raw`))).toBe(false);
  });

  it.each(surfaces)('are kept when Arabic and Hebrew use them, %s', (_, draw) => {
    expect(draw('مرحبا&#8207; (1) \u2067אב\u2069')).toContain('مرحبا\u200F (1) \u2067אב\u2069');
  });
});

describe('a line break written as a carriage return alone', () => {
  it.each(surfaces)('keeps the words around it apart, %s', (_, draw) => {
    expect(draw('one\rtwo')).toMatch(/one\s+two/);
    expect(draw('one\r\rtwo')).not.toMatch(/onetwo/);
  });
});

describe('a plan on its approval card', () => {
  const page = (text: string) => renderToStaticMarkup(createElement(Preview, { kind: 'plan', text }));
  const terminal = async (plan: string) =>
    stripVTControlCharacters(await terminalCard({ tool: exitPlanTool as never, preview: plan }));
  const wordsOf = (drawn: string) => drawn.replace(/<[^>]*>/g, '').replaceAll('&amp;', '&');
  const cards: [string, (plan: string) => string | Promise<string>][] = [
    ['in the terminal', terminal],
    ['on the page', page],
  ];

  it.each(cards)('writes out what can’t be seen, typed raw or named by its number, %s', async (_, draw) => {
    const raw = 'one\x1b\x07\u202E\u200B two';
    const named = 'one&#27;&#x7;&#8238;&#x200B; two';
    for (const text of [raw, named, `**${raw}**`, `**${named}**`, `# ${named}`, `- ${named}`, `| ${named} |\n|---|`])
      expect(await draw(text), text.replace(/[^ -~]/g, '?')).toContain('one\\u001b\\u0007\\u202e\\u200b two');
    expect(await draw(`\`${raw}\``)).toContain('one\\u001b\\u0007\\u202e\\u200b two');
  });

  it.each(cards)('keeps what belongs to its words, and code as it is written, %s', async (_, draw) => {
    for (const text of ['می\u200Cخواهم', 'می&#8204;خواهم', '👩\u200D💻', '👩&#x200D;💻', '10\u00A0km'])
      expect(await draw(text), text).not.toMatch(/\\u/);
    expect((await draw('`a &#27; b`')).replaceAll('&amp;', '&')).toContain('a &#27; b');
  });

  it.each(cards)('shows every word of it, also those an answer leaves out, %s', async (_, draw) => {
    for (const text of [
      '| step |\n|---|\n| 1 | and then this |',
      '[docs](https://quail.test "and then this")',
      '![](https://quail.test/a.png "and then this")',
      '[docs][and then this]\n\n[and then this]: https://quail.test',
      '[docs][d]\n\n[d]: https://quail.test\n[e]: https://quail.test "and then this"',
      '```sh and then this\necho hi\n```',
      'x $a \\phantom{\\text{and then this}}$',
      'x $a % and then this\n$',
      '$$\n\\def\\b{\\text{and then this}}\n$$',
    ])
      expect(await draw(text), text).toContain('and then this');
  });

  it.each(cards)('draws a table that has a head over every cell as a table, %s', async (_, draw) => {
    for (const row of ['| 1 | 2 |', '| 1 |', '| `a \\| b` | \\* &amp; **c** |', '|  1  |  می\u200Cخواهم  |'])
      expect(await draw(`| a | b |\n|:--|--:|\n${row}\n`), row).not.toContain('--:');
  });

  it.each(cards)('says where a link in it goes and where a picture is, with nothing left out, %s', async (_, draw) => {
    const words = async (text: string) => wordsOf(await draw(text));
    expect(await words(`[docs](https://quail.test/${REVERSED}gpj)`)).toContain('docs (https://quail.test/\\u202egpj)');
    expect(await words('[docs](https://quail.test/&#8238;gpj)')).toContain('docs (https://quail.test/&#8238;gpj)');
    for (const address of ['https://quail.test/a', 'mailto:a@quail.test?subject=b', 'notes/a.md', 'javascript:a()'])
      for (const text of [`[docs](${address})`, `![docs](${address})`])
        expect(await words(text), text).toContain(`docs (${address})`);
    expect(await words('see [](https://quail.test/a)')).toContain('(https://quail.test/a)');
  });

  it.each(cards)('draws each address as it is, %s', async (_, draw) => {
    // Markdown takes its marks out of a link's words, also when the words are the address.
    for (const address of ['https://quail.test/_a_/b', 'https://quail.test/*a*', 'https://quail.test/`a`'])
      expect(wordsOf(await draw(`[${address}](${address})`)), address).toContain(`(${address})`);
    const lookAlikes = {
      // A host as a browser looks it up; the rest, and a host no browser would open, as the escapes of an address.
      'https://\u0430pple.test/a': 'https://xn--pple-43d.test/a',
      'https://a@\u0430pple.test:8443/\u0430?\u0430#\u0430': 'https://a@xn--pple-43d.test:8443/%D0%B0?%D0%B0#%D0%B0',
      'https://\u0430pple.test:99999/a': 'https://%D0%B0pple.test:99999/a',
      'https://quail.test/א/1/ב/2': 'https://quail.test/%D7%90/1/%D7%91/2',
    };
    for (const [address, shown] of Object.entries(lookAlikes))
      for (const text of [`[docs](${address})`, `![docs](${address})`, `<${address}>`, `[docs][d]\n\n[d]: ${address}`])
        expect(wordsOf(await draw(text)), text).toContain(`(${shown})`);
    expect(wordsOf(await draw('[docs](notes/\u0430.md)'))).toContain('docs (notes/%D0%B0.md)');
  });

  it.each(cards)('gives the address a browser opens after one that is no link, %s', async (_, draw) => {
    const [address, shown] = ['https://\u0430pple.test/a', 'https://xn--pple-43d.test/a'];
    const drawn = {
      [`Open ${address}, then go on`]: `Open ${address} (${shown}), then go on`,
      [`- **${address}**`]: `${address} (${shown})`,
      [`[d]: ${address} (a title)`]: `[d]: ${address} (${shown}) (a title)`,
      [`Run \`curl ${address}\` and \`ls\``]: `Run curl ${address} (${shown}) and ls`,
      '`http://\u0442\u0435st http://\u0442\u0435st/a`': '(http://xn--st-mlc5c, http://xn--st-mlc5c/a)',
      // Said once: a link has its address after its words already, and one in ASCII is what a browser opens.
      'Open https://quail.\u0442\u0435st/a now':
        'Open https://quail.\u0442\u0435st/a (https://quail.xn--st-mlc5c/a) now',
      '[d]: https://quail.test/a': '[d]: https://quail.test/a',
    };
    for (const [text, line] of Object.entries(drawn)) {
      const words = wordsOf(await draw(text));
      expect(words, text).toContain(line);
      expect(words, text).not.toMatch(/\) \(https:/);
    }
  });

  it('takes a very long word in it as quickly as any other', () => {
    const started = performance.now();
    renderMarkdown('a-'.repeat(100_000), 100, { plan: true });
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it.each(cards)('says an address once when it is the words of its link, %s', async (_, draw) => {
    for (const text of ['<https://quail.test/a>', 'https://quail.test/a', '<a@quail.test>'])
      expect((await draw(text)).replace(/<[^>]*>/g, ''), text).not.toMatch(/\((https|mailto):/);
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
