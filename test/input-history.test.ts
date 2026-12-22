import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement } from 'react';
import { describe, expect, it } from 'vitest';
import { TextInput } from '../src/ui/input';

const UP = '\x1b[A';
const DOWN = '\x1b[B';
const settled = () => new Promise((r) => setTimeout(r, 60));

/** What Enter sends after these keys, in a box whose history is "first" then "second". */
async function sentAfter(keys: string[]): Promise<string[]> {
  const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
  Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin });
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30 }) as unknown as NodeJS.WriteStream;
  const sent: string[] = [];
  const app = render(
    createElement(TextInput, { active: true, history: ['first', 'second'], onSubmit: (v: string) => sent.push(v) }),
    { stdin, stdout, debug: true, patchConsole: false, exitOnCtrlC: false },
  );
  for (const k of [...keys, '\r']) {
    await settled();
    stdin.write(k);
  }
  await settled();
  app.unmount();
  return sent;
}

describe('the arrows and the message history', () => {
  it('Down past the newest message keeps what is typed, however often it is pressed', async () => {
    expect(await sentAfter(['half a thought', DOWN, DOWN])).toEqual(['half a thought']);
    expect(await sentAfter(['draft', UP, DOWN, DOWN, DOWN])).toEqual(['draft']);
  });

  it('Up and Down still step through it', async () => {
    expect(await sentAfter([UP])).toEqual(['second']);
    expect(await sentAfter([UP, UP, DOWN])).toEqual(['second']);
  });
});
