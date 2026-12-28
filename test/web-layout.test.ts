import { describe, expect, it } from 'vitest';
import type { Block } from '../src/interaction/blocks';
import type { ServerDraft } from '../web/src/extensionspage';
import { inView } from './page-view';

/*
 * What the page's rules do once they are laid out: which way a command reads in the box it is edited in, how an option
 * in another script reads, and whether the image viewer's last row can be reached. Hebrew, since a test's own source
 * then shows the letters apart; Arabic goes the same way.
 */

const approval = (over: Partial<Extract<Block, { kind: 'approval' }>>) =>
  JSON.stringify({
    id: 't:2',
    kind: 'approval',
    turnId: 't',
    decisionId: 'd1',
    tool: 'run_command',
    label: 'ls',
    risk: 'exec',
    choices: ['yes', 'edit', 'no'],
    ...over,
  });
/** The card, once it has been in sight for long enough that it takes a click (APPROVAL_GRACE_MS). */
const card = (block: string) =>
  `T.draw('ApprovalCard', { block: ${block}, onAnswer: async () => true, autoFocus: false });
   await wait();
   await wait()`;

describe.runIf(process.platform === 'darwin')('a box that holds a command', { timeout: 60_000 }, () => {
  it('shows it in the order it runs, also when it starts with a letter of a right-to-left script', async () => {
    const command = 'דוח --all /tmp';
    const got = await inView(`
      ${card(approval({ label: command, command }))};
      // A click counts once the card has been in sight for a moment (APPROVAL_GRACE_MS).
      await wait();
      await wait();
      button('Edit first').click();
      await wait();
      return drawnIn(document.querySelector('textarea'), ['דוח', '--all', '/tmp']);
    `);
    expect(got).toEqual(['דוח', '--all', '/tmp']);
  });

  it('still takes the direction of the words when it holds a note', async () => {
    const got = await inView(`
      ${card(approval({ choices: ['yes', 'feedback', 'no'] }))};
      // A click counts once the card has been in sight for a moment (APPROVAL_GRACE_MS).
      await wait();
      await wait();
      button('No, with a note').click();
      await wait();
      const note = document.querySelector('textarea');
      note.value = 'דוח one two';
      return drawnIn(note, ['דוח', 'one']);
    `);
    expect(got).toEqual(['one', 'דוח']);
  });

  it('does the same in every box of an MCP server that quail runs or calls as it is written', async () => {
    const program: Partial<ServerDraft> = { command: 'דוח run', args: 'דוח run', env: 'דוח=run', cwd: 'דוח/run' };
    const address: Partial<ServerDraft> = { transport: 'http', url: 'דוח/run', headers: 'דוח=run' };
    const start = { name: 's', transport: 'stdio', command: '', args: '', env: '', cwd: '', url: '', headers: '' };
    const got = await inView(`
      const noop = () => {};
      const read = (draft) => {
        const form = T.draw('ServerForm', { start: draft, create: false, actions: {}, onChanged: noop, onClose: noop });
        const boxes = [...form.querySelectorAll('input:not([type=checkbox]), textarea')].filter((b) => b.value.startsWith('דוח'));
        const order = Object.fromEntries(boxes.map((b) => [b.labels[0].textContent, drawnIn(b, ['דוח', 'run']).join(' ')]));
        form.remove();
        return order;
      };
      return { ...read(${JSON.stringify({ ...start, ...program })}), ...read(${JSON.stringify({ ...start, ...address })}) };
    `);
    expect(got).toEqual({
      Command: 'דוח run',
      Arguments: 'דוח run',
      Environment: 'דוח run',
      'Working folder (optional)': 'דוח run',
      URL: 'דוח run',
      Headers: 'דוח run',
    });
  });
});

describe.runIf(process.platform === 'darwin')('an option of a question', { timeout: 60_000 }, () => {
  it('reads in the direction of its own first letter', async () => {
    const question = { text: 'Which?', options: ['דוח one two', 'one דוח two'] };
    const got = await inView(`
      ${card(approval({ tool: 'ask_user', question, choices: ['pick', 'no'] }))};
      const [hebrew, english] = document.querySelectorAll('.question-option');
      return [drawn(hebrew, ['דוח', 'one']), drawn(english, ['one', 'דוח', 'two'])];
    `);
    expect(got).toEqual([
      ['one', 'דוח'],
      ['one', 'דוח', 'two'],
    ]);
  });

  it('does so beside a box to tick, wraps when it is long, and has its box by its first line', async () => {
    const long = `one ${'long reason '.repeat(16)}${'x'.repeat(120)}`;
    const question = { text: 'Which?', options: ['דוח one two', 'one דוח two', long], multiple: true as const };
    const got = await inView(
      `
      ${card(approval({ tool: 'ask_user', question, choices: ['picks', 'feedback', 'no'] }))};
      const [hebrew, english, long] = document.querySelectorAll('.question-tick');
      const at = (e) => e.getBoundingClientRect();
      const middle = (box) => (box.top + box.bottom) / 2;
      const label = long.querySelector('label');
      const words = document.createRange();
      words.selectNodeContents(label);
      const lines = [...words.getClientRects()];
      const box = at(long.querySelector('input'));
      const page = at(document.querySelector('.approval'));
      return {
        hebrew: drawn(hebrew, ['דוח', 'one']),
        english: drawn(english, ['one', 'דוח', 'two']),
        // Both labels stand beside their boxes, on the side the list does.
        sides: [hebrew, english].map((e) => Math.round(at(e.querySelector('label')).left)),
        lines: new Set(lines.map((l) => Math.round(l.top))).size > 1,
        inCard: at(label).right <= page.right && document.documentElement.scrollWidth <= innerWidth,
        firstLine: Math.abs(middle(lines[0]) - middle(box)) <= 1,
      };`,
      { width: 390, height: 600 },
    );
    expect(got).toMatchObject({ hebrew: ['one', 'דוח'], english: ['one', 'דוח', 'two'] });
    expect(got.sides[0]).toBe(got.sides[1]);
    expect(got).toMatchObject({ lines: true, inCard: true, firstLine: true });
  });
});

describe.runIf(process.platform === 'darwin')('the image viewer', { timeout: 60_000 }, () => {
  const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  /** Whether Done shows inside the dialog once a wheel or a finger has scrolled whatever scrolls there. */
  const doneInReach = (size: { width: number; height: number }) =>
    inView(
      `
      const image = { name: 'shot.png', mime: 'image/png', data: '${PIXEL}' };
      T.draw('ImageViewer', { image, onClose: () => {}, onSave: () => {} });
      // The image is decoded, then drawn, and the dialog slides in: measured before that, everything is still moving.
      while (document.querySelector('.viewer-canvas').hidden) await wait();
      await settled();
      const dialog = document.querySelector('dialog');
      // Only a box the owner can scroll counts: a script can move a clipped one as well.
      const scrolls = [dialog, ...dialog.querySelectorAll('*')].filter((e) => getComputedStyle(e).overflowY === 'auto');
      for (const box of scrolls) box.scrollTop = box.scrollHeight;
      const done = button('Done').getBoundingClientRect();
      const frame = dialog.getBoundingClientRect();
      return done.height > 0 && done.bottom <= Math.min(frame.bottom, innerHeight) && done.top >= frame.top;`,
      size,
    );

  it('has Done in reach on a phone on its side, and in a window too short for its rows', async () => {
    expect(await doneInReach({ width: 667, height: 375 })).toBe(true);
    expect(await doneInReach({ width: 667, height: 230 })).toBe(true);
  });
});
