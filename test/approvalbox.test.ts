import { Box, renderToString } from 'ink';
import { createElement } from 'react';
import { describe, expect, it } from 'vitest';
import { rerunQuestion } from '../src/agent/rerun';
import type { ApprovalRequest } from '../src/agent/session';
import { askExpertTool } from '../src/tools/expert';
import type { ToolDef } from '../src/tools/registry';
import { runCommandTool } from '../src/tools/shell';
import { Approval } from '../src/ui/approval';
import { type ApprovalWords, approvalFit, scrollLine } from '../src/ui/approvalbox';
import { conflictOptions } from '../src/ui/conflict';
import { ConflictDialog } from '../src/ui/conflictdialog';

const command = (text: string, over: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
  tool: runCommandTool,
  label: text,
  args: { command: text },
  risk: 'exec',
  ...over,
});
/** A tool with no preview of its own, as an MCP server's is. */
const other = (args: Record<string, unknown>): ApprovalRequest => ({
  tool: { name: 'mcp_thing' } as ToolDef,
  label: 'thing',
  args,
  risk: 'exec',
});
const long = Array.from({ length: 60 }, (_, i) => `echo "line ${i + 1}."`).join('\n');

/** The box as lines without colours or its bar, drawn in the margins the app gives it. */
function drawn(req: ApprovalRequest, o: { width?: number; maxRows?: number; auto?: boolean } = {}): string[] {
  const { width = 77, maxRows, auto = false } = o;
  const box = createElement(Approval, { req, onAnswer() {}, autoAvailable: true, auto, width, maxRows });
  return plain(renderToString(createElement(Box, { width, flexDirection: 'column' }, box), { columns: width }));
}
const plain = (out: string) =>
  out
    .replace(/\x1b\[[0-9;]*m/g, '')
    .split('\n')
    .map((l) => l.replace(/^┃ ?/, '').trimEnd());

describe('an act for the owner', () => {
  const event: ApprovalRequest = {
    tool: { name: 'reminders' } as ToolDef,
    label: 'add_event Dentist',
    args: { action: 'add_event', title: 'Dentist' },
    risk: 'write',
    rule: 'reminders',
    shown: {
      title: 'Add an event: Dentist\u202e',
      rows: [
        { label: 'Calendar', value: 'the first one that can be changed' },
        { label: 'When', value: 'Thursday 31 December 2026, 14:00' },
        { label: 'How long', value: '45 minutes' },
      ],
    },
  };

  it('is titled by what it would do, and shows its rows in place of the arguments', () => {
    const box = drawn(event).join('\n');
    expect(box.trimStart()).toMatch(/^Add an event: Dentist\\u202e\n/);
    expect(box).toContain('Calendar   the first one that can be changed');
    expect(box).toContain('When       Thursday 31 December 2026, 14:00');
    expect(box).toContain('How long   45 minutes');
    expect(box).not.toContain('add_event');
    expect(box).toContain("Yes, and don't ask again for reminders and events this session");
    expect(box).toContain('Yes, and always allow reminders in this project');
  });

  it('names each file of a mail with its size and its folder, and shows how a text begins', () => {
    const file = { path: '/Users/me/Documents/Contracts/Contract Dana.pdf', size: 214_000, sha256: 'ab' };
    const notes = { name: 'notes.txt', path: '/Users/me/notes.txt', size: 12, sha256: 'cd', start: 'Dear Dana,' };
    const shown = {
      title: 'Send a mail with 2 files to dana@example.com',
      rows: [{ label: 'To', value: 'dana@example.com' }],
      body: 'Here it is.',
      files: [{ name: 'Contract Dana.pdf', ...file }, notes],
    };
    const mail = {
      ...event,
      tool: { name: 'mail' } as ToolDef,
      rule: undefined,
      reason: 'it goes to other people',
      shown,
    };
    const box = drawn(mail).join('\n');
    expect(box.trimStart()).toMatch(/^Send a mail with 2 files to dana@example\.com\n/);
    const line = box.replace(/\s+/g, ' ');
    expect(line).toMatch(/Contract Dana\.pdf, 214 KB, in \S*\/Documents\/Contracts/);
    expect(line).toContain('notes.txt, 1 KB, in');
    expect(line).toContain('Dear Dana,');
    expect(line).not.toMatch(/don't ask again|always allow/);
  });

  it.each([12, 9])('is never cut in its title, which alone names the event, in %i rows', (maxRows) => {
    // An event's or a reminder's name is only in the title: a cut one could be said yes to unread.
    const name = `Dentist with Dr Ana Example at the clinic on the corner of ${'the long street '.repeat(5)}end`;
    const title = `Add an event: ${name}`;
    expect(title.length).toBeGreaterThanOrEqual(150);
    const long = { ...event, shown: { ...event.shown, title } } as ApprovalRequest;
    const lines = drawn(long, { maxRows });
    const squeezed = (text: string) => text.replace(/\s+/g, '');
    expect(squeezed(lines.join(' '))).toContain(squeezed(title));
    expect(lines.join('\n')).not.toMatch(/Add an event: .*…/);
  });
});

describe('text to approve', () => {
  it('says when a command keeps running in the background', () => {
    const dev = (background?: boolean) => command('npm run dev', { args: { command: 'npm run dev', background } });
    const box = drawn(dev(true)).join('\n');
    expect(box).toContain('$ npm run dev\n');
    expect(box).toContain('Run it and keep it running in the background?');
    for (const usual of [dev(), dev(false), other({ background: true })])
      expect(drawn(usual).join('\n')).toContain('Do you want to proceed?');
  });

  it('says when it cuts the arguments of a call', () => {
    const box = drawn(other({ a: 'x'.repeat(500) })).join(' ');
    expect(box.replace(/\s+/g, ' ')).toContain('… 208 more characters not shown');
    expect(drawn(other({ a: 'x'.repeat(200) })).join(' ')).not.toContain('not shown');
  });

  it('names the rows on screen, in short where the line would not fit', () => {
    const at = { first: 4, shown: 3, total: 61 };
    expect(scrollLine({ ...at, width: 72 })).toBe('── lines 5–7 of 61 · PgUp/PgDn to scroll ──');
    expect(scrollLine({ ...at, width: 32 })).toBe('lines 5–7 of 61 · PgUp/PgDn');
  });
});

describe('a question to the expert', () => {
  it('stands under the title, with the model and the files, and its label is not said twice', () => {
    const question = 'Why does a stay 1 after b changes?';
    const preview = [
      'To openrouter/acme/big, a hosted model',
      '',
      'With these files:',
      '- a.ts, 40 bytes',
      '',
      question,
    ];
    const box = drawn({
      tool: askExpertTool,
      label: question,
      args: { question },
      risk: 'write',
      preview: preview.join('\n'),
    });
    const text = box.join('\n');
    expect(text).toContain('Ask the expert?');
    for (const line of preview) expect(text).toContain(line);
    expect(text.split(question)).toHaveLength(2);
    expect(text).toContain("don't ask again for questions to the expert this session");
  });
});

describe('the approval box in the rows it is given', () => {
  const words = (over: Partial<ApprovalWords> = {}): ApprovalWords => ({
    title: 'Run command',
    preview: long.split('\n'),
    reasons: ['▲ Needs your OK: it deletes files'],
    question: 'Do you want to proceed?',
    options: ['❯ 1. Yes', '❯ 2. Edit the command first', '❯ 3. No, tell quail what to do instead'],
    ...over,
  });
  const at = (maxRows: number, w = words()) => approvalFit(w, { width: 77, maxRows, sel: 0 });

  it('scrolls the preview first, then gives up the blank lines', () => {
    expect(at(80)).toMatchObject({ spaced: true, shown: 60, scrolls: false });
    // Eleven rows round the preview, blank ones included, and one for the scroll line.
    expect(at(20)).toMatchObject({ spaced: true, shown: 8, scrolls: true, folded: false });
    expect(at(14)).toMatchObject({ spaced: false, shown: 7, scrolls: true, folded: false });
  });

  it('cuts the answers to a line each before the reason, and the selected one last', () => {
    const wordy = words({
      reasons: [`▲ Needs your OK: ${'a long reason '.repeat(12).trim()}`],
      options: ['❯ 1. Yes', `❯ 2. Yes, and always allow ${'npm run build '.repeat(8)}`, '❯ 3. No'],
    });
    expect(approvalFit(wordy, { width: 77, maxRows: 12, sel: 0 })).toMatchObject({ folded: true, scrolls: true });
    const tight = approvalFit(wordy, { width: 77, maxRows: 8, sel: 0 });
    expect(tight.reasons).toHaveLength(1);
    expect(tight.reasons[0].endsWith('…')).toBe(true);
    expect(tight).toMatchObject({ shown: 1, scrolls: true });
  });

  it.each([
    [77, 8],
    [57, 9],
    [37, 8],
  ])('keeps the question whole when it cuts what the sandbox says, %i columns in %i rows', (width, maxRows) => {
    const path = '/Users/me/Library/Application Support/thing/cache/file.db';
    const blocked = words({ reasons: [`▲ ${rerunQuestion({ path })}`], question: undefined });
    const { reasons } = approvalFit(blocked, { width, maxRows, sel: 0 });
    expect(reasons[0]).toMatch(/(^|…\n)Run it again without the sandbox\?$/);
  });

  it('leaves the text box room, and drops the preview of a command that is being edited', () => {
    const typing = { hint: 'Edit the command, then enter to run it (esc to go back)', lines: 60, edits: true };
    expect(at(11, words({ typing }))).toMatchObject({ shown: 0, scrolls: false, lines: 6 });
    expect(at(30, words({ preview: ['$ ls'], typing: { ...typing, lines: 1 } }))).toMatchObject({
      spaced: true,
      shown: 1,
      lines: 19,
    });
    const note = { hint: 'What should quail do instead? (esc to go back)', lines: 1, edits: false };
    expect(at(16, words({ typing: note }))).toMatchObject({ scrolls: true, lines: 3, shown: 7 });
    expect(at(9, words({ typing: note }))).toMatchObject({ scrolls: true, lines: 1 });
  });

  const requests: Record<string, ApprovalRequest> = {
    'a long command': command(long, { rule: 'run_command(npm run build*)' }),
    'one endless line': command('x'.repeat(5000), { reason: 'it deletes files' }),
    'a short command': command('ls -la'),
    'a long background command': command(long, { args: { command: long, background: true } }),
    'a blocked command': command(long, {
      reason: 'it would run outside the sandbox',
      sandboxBlocked: { path: '/opt/homebrew/lib/node_modules/node-gyp', prefix: 'npm install -g', network: 'x' },
    }),
    'an edit': { ...other({}), preview: long },
    'bare arguments': other({ text: 'word '.repeat(200) }),
    'a plan': { ...other({ plan: '- step one\n'.repeat(40) }), tool: { name: 'exit_plan' } as ToolDef },
  };
  it.each(Object.entries(requests))(
    'never takes more rows than it has for %s, and keeps every answer',
    (_name, req) => {
      const answers = plain(drawn(req, { maxRows: 200 }).join('\n')).filter((l) => /^(❯| ) \d\. /.test(l));
      for (const width of [77, 37])
        for (let maxRows = 17; maxRows >= 11; maxRows--) {
          // The narrow box wraps the answers and the reason, so it needs a few rows more.
          const room = width === 37 ? maxRows + 4 : maxRows;
          const box = drawn(req, { width, maxRows: room });
          // One blank row under the box is not the box's.
          while (box.at(-1) === '') box.pop();
          expect(box.length, `${width}×${room}`).toBeLessThanOrEqual(room);
          expect(box.filter((l) => /^(❯| ) \d\. /.test(l))).toHaveLength(answers.length);
          const said = box.join(' ').replace(/\s+/g, ' ');
          if (req.sandboxBlocked) expect(said).toContain('Run it again without the sandbox?');
          else if (req.args.background) expect(said).toContain('Run it and keep it running in the background?');
          else expect(said).toContain(req.tool.name === 'exit_plan' ? 'Approve this plan?' : 'Do you want to proceed?');
          if (req.reason && !req.sandboxBlocked) expect(said).toContain('Needs your OK: it deletes files');
        }
    },
  );
});

describe('the box that asks before /undo overwrites', () => {
  it('scrolls a long diff in the rows it has, its choices and keys on screen', () => {
    const prompt = {
      title: 'a.txt changed outside quail',
      preview: long,
      options: conflictOptions({ skip: 'Skip it', overwrite: 'Overwrite it' }),
      onChoose() {},
    };
    for (const [width, maxRows] of [
      [77, 16],
      [77, 11],
      [37, 17],
    ]) {
      const box = createElement(ConflictDialog, { prompt, onChoose() {}, width, maxRows });
      const lines = plain(renderToString(createElement(Box, { width }, box), { columns: width }));
      while (lines.at(-1) === '') lines.pop();
      expect(lines.length).toBeLessThanOrEqual(maxRows);
      const said = lines.join(' ').replace(/\s+/g, ' ');
      for (const text of ['lines 1–', 'of 60 · PgUp/PgDn', '❯ 1. Cancel', '3. Overwrite it', 'esc cancel'])
        expect(said).toContain(text);
    }
  });
});
