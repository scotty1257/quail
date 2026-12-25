import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApprovalAnswer, ApprovalRequest } from '../src/agent/session';
import { LET_GO_MS } from '../src/interaction/heldkey';
import { askUserTool } from '../src/tools/ask';
import { runCommandTool } from '../src/tools/shell';
import { Approval } from '../src/ui/approval';
import { Question } from '../src/ui/question';
import { APPROVAL_GRACE_MS } from '../src/ui/typeahead';
import { watchWrites } from './helpers';

/*
 * In a small window the answers that aren't selected are cut to one line. The number of such an answer selects it, so
 * it can be read in full, and only a second press gives it. The tests own the clock the boxes read.
 */
let now = 0;
const uptime = process.uptime();
beforeEach(() => {
  // Never back: the last key of one test must not look like it is still held in the next.
  now += 1_000_000;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  // What quail stood still is taken off that time (awake.ts), by a clock of its own: a busy machine must not count here.
  vi.spyOn(process, 'uptime').mockReturnValue(uptime);
});
afterEach(() => vi.restoreAllMocks());

const WIDTH = 60;
const lines = Array.from({ length: 30 }, (_, i) => `echo "line ${i + 1}."`).join('\n');
const command: ApprovalRequest = {
  tool: runCommandTool,
  label: lines,
  args: { command: lines },
  risk: 'exec',
  rule: 'run_command(npm run build:production:with-source-maps*)',
};
const wordy = 'which has a lot more to say about itself '.repeat(3);
const options = ['One', `Two, ${wordy}and ends here`, 'Three', `Four, ${wordy}and that is all`];
const question: ApprovalRequest = {
  tool: askUserTool,
  label: 'Which one?',
  args: {},
  risk: 'safe',
  question: { text: 'Which one?', options },
};

/** The box for `req` in `maxRows` rows, on screen long enough to be answered. */
async function show(req: ApprovalRequest, maxRows: number) {
  const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
  Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin });
  const stdout = Object.assign(new PassThrough(), { columns: WIDTH, rows: 40 }) as unknown as NodeJS.WriteStream;
  let frame = '';
  watchWrites(stdout, (chunk) => {
    frame = chunk;
  });
  const answers: ApprovalAnswer[] = [];
  const o = { req, onAnswer: (a: ApprovalAnswer) => answers.push(a), width: WIDTH, maxRows };
  const box = req.question
    ? createElement(Question, o)
    : createElement(Approval, { ...o, autoAvailable: false, auto: false });
  const app = render(box, { stdin, stdout, debug: true, patchConsole: false, exitOnCtrlC: false });
  await app.waitUntilRenderFlush();
  now += APPROVAL_GRACE_MS;
  /** The box's words on one line, however they are wrapped. */
  const said = () =>
    frame
      .replace(/\x1b\[[0-9;]*m/g, '')
      .replace(/^┃/gm, '')
      .replace(/\s+/g, ' ');
  const press = async (key: string) => {
    stdin.write(key);
    await new Promise((r) => setTimeout(r, 30));
    await app.waitUntilRenderFlush();
  };
  return { answers, said, press, stop: () => app.unmount() };
}

describe('the number of an answer that is cut', () => {
  it.each([
    ['a command', command, 11, "Yes, and don't ask again for", 'this session', 'always'],
    ['a question', question, 9, 'Two, which has a lot more', 'and ends here', { pick: 2 }],
  ])('selects it, and gives it when pressed again: %s', async (_name, req, maxRows, start, end, answer) => {
    const box = await show(req, maxRows);
    expect(box.said()).toContain(start);
    expect(box.said()).not.toContain(end);
    await box.press('2');
    expect(box.answers).toEqual([]);
    expect(box.said()).toContain(`❯ 2. ${start}`);
    expect(box.said()).toContain(end);
    // Held down, or pressed again before it can have been read, it gives nothing.
    await box.press('2');
    now += LET_GO_MS - 1;
    await box.press('2');
    expect(box.answers).toEqual([]);
    now += LET_GO_MS;
    await box.press('2');
    expect(box.answers).toEqual([answer]);
    box.stop();
  });

  it.each([
    ['a command', command, 11, "Yes, and don't ask again for", 'this session', 'always'],
    ['a question', question, 9, 'Two, which has a lot more', 'and ends here', { pick: 2 }],
  ])('waits as long after the arrows: %s', async (_name, req, maxRows, start, end, answer) => {
    const box = await show(req, maxRows);
    // Down and Enter in one read, then Enter right after the frame: nobody can have read the answer.
    await box.press('\x1b[B\r');
    await box.press('\r');
    expect(box.answers).toEqual([]);
    expect(box.said()).toContain(`❯ 2. ${start}`);
    expect(box.said()).toContain(end);
    now += LET_GO_MS;
    await box.press('\r');
    expect(box.answers).toEqual([answer]);
    box.stop();
  });

  it('gives an answer that shows whole at once', async () => {
    const asked = await show(question, 9);
    await asked.press('3');
    expect(asked.answers).toEqual([{ pick: 3 }]);
    asked.stop();
    const roomy = await show(question, 30);
    await roomy.press('2');
    expect(roomy.answers).toEqual([{ pick: 2 }]);
    roomy.stop();
  });
});
