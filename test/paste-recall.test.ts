import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement } from 'react';
import { describe, expect, it } from 'vitest';
import { FollowupQueue } from '../src/interaction/followups';
import { TextInput } from '../src/ui/input';

const sleep = () => new Promise((r) => setTimeout(r, 60));

describe('a queued follow-up with a big paste, taken back with ↑', () => {
  it('sends the pasted text when sent again', async () => {
    const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
    stdin.isTTY = true;
    stdin.setRawMode = () => stdin;
    stdin.ref = () => stdin;
    stdin.unref = () => stdin;
    const stdout = new PassThrough() as unknown as NodeJS.WriteStream;
    stdout.columns = 100;
    stdout.rows = 30;
    // As app.tsx does while busy: submit enqueues {text, typed}; ↑ in the empty box recalls.
    const queue = new FollowupQueue();
    const sent: string[] = [];
    const app = render(
      createElement(TextInput, {
        active: true,
        onSubmit: (text: string, typed?: string) => {
          sent.push(text);
          queue.push({ text, typed: typed ?? text });
        },
        recall: () => queue.recall(),
      }),
      { stdin, stdout, debug: true, patchConsole: false, exitOnCtrlC: false },
    );
    const paste = Array.from({ length: 12 }, (_, i) => `line ${i}`).join('\n');
    for (const keys of [`\x1b[200~${paste}\x1b[201~`, '\r', '\x1b[A', '\r']) {
      await sleep();
      stdin.write(keys);
    }
    await sleep();
    app.unmount();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toBe(paste);
  });
});
