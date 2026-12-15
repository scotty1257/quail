import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement } from 'react';
import { describe, expect, it } from 'vitest';
import { complete } from '../src/ui/complete';
import { TextInput } from '../src/ui/input';

function terminal() {
  const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
  stdin.isTTY = true;
  stdin.setRawMode = () => stdin;
  stdin.ref = () => stdin;
  stdin.unref = () => stdin;
  const stdout = new PassThrough() as unknown as NodeJS.WriteStream;
  stdout.columns = 100;
  stdout.rows = 30;
  return { stdin, stdout };
}
const sleep = () => new Promise((r) => setTimeout(r, 60));

async function type(keys: string[], paths = ['src/a.ts', 'src/']) {
  const t = terminal();
  const sent: string[] = [];
  const changes: string[] = [];
  const app = render(
    createElement(TextInput, {
      active: true,
      onSubmit: (v: string) => sent.push(v),
      onChange: (v: string) => changes.push(v),
      complete: (v: string, c: number) => complete(v, c, [], paths),
    }),
    { stdin: t.stdin, stdout: t.stdout, debug: true, patchConsole: false, exitOnCtrlC: false },
  );
  for (const k of keys) {
    await sleep();
    t.stdin.write(k);
  }
  await sleep();
  app.unmount();
  return { sent, changes };
}

describe('Enter on an @ suggestion', () => {
  it('sends a message that ends in an @folder', async () => {
    const { sent } = await type(['what is in @src/', '\r']);
    expect(sent).toEqual(['what is in @src/']);
  });

  it('still picks a different suggestion', async () => {
    const { sent, changes } = await type(['look at @src/a', '\r']);
    expect(sent).toEqual([]);
    expect(changes.at(-1)).toBe('look at @src/a.ts ');
  });

  it('still completes a half-typed folder with Tab', async () => {
    const { sent, changes } = await type(['go to @sr', '\t']);
    expect(sent).toEqual([]);
    expect(changes.at(-1)).toBe('go to @src/');
  });
});
