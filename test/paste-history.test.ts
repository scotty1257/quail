import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { TextInput } from '../src/ui/input';

/** A terminal Ink can read keys from and draw to. */
function terminal() {
  const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
  stdin.isTTY = true;
  stdin.setRawMode = () => stdin;
  stdin.ref = () => stdin;
  stdin.unref = () => stdin;
  const stdout = new PassThrough() as unknown as NodeJS.WriteStream;
  stdout.columns = 200;
  stdout.rows = 30;
  return { stdin, stdout };
}

const tick = () => new Promise((r) => setTimeout(r, 60));

describe('a cleared paste in the input history', () => {
  it('keeps the pasted text, not its placeholder, so recalling it later sends the text', async () => {
    const t = terminal();
    const history: string[] = [];
    const app = render(createElement(TextInput, { active: true, onSubmit: () => {}, history, escClears: true }), {
      stdin: t.stdin,
      stdout: t.stdout,
      debug: true,
      patchConsole: false,
      exitOnCtrlC: false,
    });
    const pasted = Array.from({ length: 9 }, (_, i) => `line ${i + 1}`).join('\n');
    await tick();
    t.stdin.write(`\u001b[200~${pasted}\u001b[201~`);
    await tick();
    t.stdin.write('\u001b');
    await tick();
    t.stdin.write('\u001b');
    // Ink holds an Escape back for a moment, longer on a busy Mac.
    await vi.waitFor(() => expect(history).toEqual([pasted]), 3000);
    app.unmount();
  });
});
