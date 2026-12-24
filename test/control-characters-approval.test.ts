import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ApprovalAnswer, ApprovalRequest } from '../src/agent/session';
import type { ToolDef } from '../src/tools/registry';
import { runCommandTool } from '../src/tools/shell';
import { Approval } from '../src/ui/approval';
import { previewRows } from '../src/ui/approvalbox';
import { APPROVAL_GRACE_MS } from '../src/ui/typeahead';
import { promptText, writtenOut } from '../src/util/text';
import { tempDir, watchWrites } from './helpers';

/*
 * What the terminal's approval box shows of a call that holds characters nobody sees, or enough blank ones to push the
 * rest out of the window: all of it can be scrolled to, and nothing in it acts on the terminal.
 */
afterEach(() => vi.unstubAllEnvs());

const PG_DOWN = '\x1b[6~';
const CTRL_G = '\x07';
const [ERASE, REVERSED] = ['\x1b[2K\x1b[1A', '\u202e'];
const WIDTH = 70;
/** Quail's own colours, and what a terminal would act on besides them. */
const colours = /\x1b\[[0-9;]*m/g;
const acts = (text: string) => [...text.matchAll(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202D\u202E]/g)].map(([c]) => c);

const call = (over: Partial<ApprovalRequest>): ApprovalRequest => ({
  tool: runCommandTool,
  label: 'x',
  args: {},
  risk: 'exec',
  ...over,
});
const command = (text: string, over: Partial<ApprovalRequest> = {}) =>
  call({ label: text, args: { command: text }, ...over });

/** The box for `req` in `maxRows` rows, ready to be answered. */
async function show(req: ApprovalRequest, maxRows: number) {
  const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
  Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin });
  const stdout = Object.assign(new PassThrough(), { columns: WIDTH, rows: 60 }) as unknown as NodeJS.WriteStream;
  let frame = '';
  watchWrites(stdout, (chunk) => {
    if (chunk.includes('┃')) frame = chunk;
  });
  const answers: ApprovalAnswer[] = [];
  const box = createElement(Approval, {
    req,
    onAnswer: (a) => answers.push(a),
    autoAvailable: false,
    auto: false,
    width: WIDTH,
    maxRows,
  });
  const app = render(box, { stdin, stdout, debug: true, patchConsole: false, exitOnCtrlC: false });
  await app.waitUntilRenderFlush();
  const screen = () => frame.replace(colours, '').split('\n');
  const press = async (key: string) => {
    stdin.write(key);
    await new Promise((r) => setTimeout(r, 40));
    await app.waitUntilRenderFlush();
  };
  return { answers, screen, said: () => screen().join(' ').replace(/┃/g, '').replace(/\s+/g, ' '), press, app };
}

/** The numbers of the line under a preview: the first and the last row shown, and how many there are. */
const rowsShown = (screen: string[]) =>
  screen
    .join('\n')
    .match(/lines (\d+)–(\d+) of (\d+)/)
    ?.slice(1)
    .map(Number);

describe('a command to approve', () => {
  it.each([
    ['escape sequences', `echo safe ${ERASE}${'and more '.repeat(60)}${ERASE}; echo done`],
    ['a long run of spaces', `echo safe${' '.repeat(3000)}; echo done`],
    ['a long run of empty lines', `echo safe${'\n'.repeat(300)}echo done`],
  ])(
    'with %s shows every character as it is scrolled, and says how many rows there are',
    async (_what, text) => {
      const rows = previewRows(command(text), WIDTH);
      const breaks = text.split('\n').length - 1;
      expect(rows.join('')).toBe(`$ ${writtenOut(text)}`.replaceAll('\n', ''));
      expect(rows.length).toBeGreaterThan(breaks);
      const box = await show(command(text), 14);
      try {
        const seen = new Set<number>();
        for (let last = 0; last < rows.length; ) {
          const shown = rowsShown(box.screen());
          expect(shown?.[2]).toBe(rows.length);
          const [from, to] = shown as [number, number, number];
          for (let row = from; row <= to; row++) seen.add(row);
          const first = box.screen().findIndex((line) => /lines \d+–/.test(line)) - (to - from + 1);
          for (let row = from; row <= to; row++)
            expect(box.screen()[first + row - from]).toContain(rows[row - 1].trimEnd());
          expect(acts(box.screen().join('\n'))).toEqual([]);
          expect(box.said()).toContain('Do you want to proceed?');
          expect(to).toBeGreaterThan(last);
          last = to;
          await box.press(PG_DOWN);
        }
        expect(seen.size).toBe(rows.length);
        expect(box.said()).toContain('echo done');
      } finally {
        box.app.unmount();
      }
    },
    30_000,
  );
});

describe('the words round it', () => {
  it('write out what can’t be seen: the file, the reason, the network and the answers', async () => {
    const tool = { name: 'write_file' } as ToolDef;
    const write = call({ tool, label: `a${REVERSED}txt.sh`, preview: `+ 1 a${ERASE}b`, reason: `it is ${ERASE}new` });
    const blocked = { path: `/opt${ERASE}`, prefix: `npm${REVERSED} i`, network: `on${ERASE}` };
    const [file, rerun, grant] = await Promise.all([
      show(write, 40),
      show(command('ls', { sandboxBlocked: blocked }), 40),
      show(command('ls', { rule: `run_command(ls${REVERSED}*)` }), 40),
    ]);
    for (const box of [file, rerun, grant]) {
      expect(acts(box.screen().join('\n'))).toEqual([]);
      box.app.unmount();
    }
    for (const text of ['a\\u202etxt.sh', 'a\\u001b[2K\\u001b[1Ab', 'it is \\u001b[2K'])
      expect(file.said()).toContain(text);
    for (const text of ['on\\u001b[2K', 'npm\\u202e i']) expect(rerun.said()).toContain(text);
    expect(grant.said()).toContain('ls\\u202e');
  });

  it('say how much of the arguments is cut', async () => {
    const tool = { name: 'mcp_thing' } as ToolDef;
    const box = await show(call({ tool, args: { a: `${ERASE}${'x'.repeat(500)}` } }), 40);
    expect(acts(box.screen().join('\n'))).toEqual([]);
    expect(box.said()).toContain('\\u001b[2K');
    expect(box.said()).toMatch(/… \d+ more characters not shown/);
    box.app.unmount();
  });
});

describe('a command that is edited first', () => {
  /** The box with the editor open on `text`, once it may be answered. */
  async function editing(text: string, maxRows = 30) {
    const box = await show(command(text), maxRows);
    await new Promise((r) => setTimeout(r, APPROVAL_GRACE_MS + 20));
    // Another key first: the same one again so soon after the last test's would be one key held down.
    await box.press('x');
    await box.press('e');
    return box;
  }

  it('says that it holds characters that don’t show, and runs as it is when nothing is changed', async () => {
    for (const [text, holds] of [
      [`ls ${ERASE}x`, '\\u001b'],
      [`ls a${REVERSED}b`, '\\u202e'],
      ['echo a\recho b', '\\u000d'],
      ['ls a\u200bb', '\\u200b'],
    ]) {
      const box = await editing(text);
      expect(box.said(), holds).toContain(`This command holds characters that don’t show: ${holds}`);
      expect(acts(box.screen().join('\n'))).toEqual([]);
      await box.press('\r');
      expect(box.answers).toEqual(['yes']);
      box.app.unmount();
    }
  });

  it('runs what the box holds, a space at either end among it', async () => {
    const [BACKSPACE, HOME] = ['\x7f', '\x01'];
    for (const [text, keys, sent] of [
      ['rm a\u00a0', [BACKSPACE], 'rm a'],
      ['rm a\r', [BACKSPACE], 'rm a'],
      ['rm a\u00a0', [HOME, 'X'], 'Xrm a\u00a0'],
      ['ls a\\ ', [HOME, 'X'], 'Xls a\\ '],
    ] as const) {
      const box = await editing(text);
      for (const key of keys) await box.press(key);
      await box.press('\r');
      expect(box.answers).toEqual([{ edit: { command: sent } }]);
      box.app.unmount();
    }
  });

  it('shows a long paste whole, and what in it doesn’t show', async () => {
    const pasted = Array.from({ length: 12 }, (_, i) => `echo ${i + 1}\u200b`);
    const chip = 'echo "[pasted #1 · 12 lines]"; ';
    const box = await editing(chip, 40);
    await box.press(`\x1b[200~${pasted.join('\r')}\x1b[201~`);
    expect(box.said()).toMatch(/lines\]"; echo 1 .*echo 12 /);
    expect(box.said()).toContain('This command holds characters that don’t show: \\u200b');
    await box.press('\r');
    expect(box.answers).toEqual([{ edit: { command: chip + pasted.join('\n') } }]);
    box.app.unmount();
  });

  it('keeps that line in a window too short for the command', async () => {
    const box = await editing(`${'echo one\n'.repeat(40)}ls a${REVERSED}b`, 9);
    expect(box.said()).toContain('This command holds characters that don’t show: \\u202e');
    expect(box.screen().filter((line) => line.includes('┃')).length).toBeLessThanOrEqual(9);
    box.app.unmount();
  });

  it('says which ones are gone after ctrl+g, whose text comes back without them', async () => {
    const editor = join(tempDir('approval-editor'), 'editor.sh');
    writeFileSync(editor, '#!/bin/sh\nexit 0\n');
    chmodSync(editor, 0o755);
    vi.stubEnv('VISUAL', editor);
    const box = await editing(`ls ${ERASE}x a\u200bb`);
    await box.press(CTRL_G);
    await vi.waitFor(() => expect(box.said()).toContain('taken out: \\u001b'), 5000);
    expect(box.said()).toContain('This command holds characters that don’t show: \\u200b');
    await box.press('\r');
    expect(box.answers).toEqual([{ edit: { command: 'ls x a\u200bb' } }]);
    box.app.unmount();
  });
});

it('a paste keeps the line breaks a terminal sends as carriage returns', () => {
  expect(promptText('one\rtwo\r\nthree')).toBe('one\ntwo\nthree');
});
