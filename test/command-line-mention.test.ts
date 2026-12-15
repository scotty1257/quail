import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement } from 'react';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { commandLineDraft } from '../src/cli/draft';
import { DEFAULTS } from '../src/config';
import { createSession } from '../src/modes';
import { App } from '../src/ui/app';
import { FakeOllama } from './fake-ollama';
import { tempDir } from './helpers';

const fake = new FakeOllama();
beforeAll(async () => {
  await fake.start();
});
afterAll(() => fake.close());

describe('quail "… @file" typed on the command line', () => {
  it('attaches the file, as the same line typed in the app does', async () => {
    const cwd = tempDir('hunt');
    writeFileSync(join(cwd, 'notes.md'), 'the launch is on Tuesday\n');
    fake.script.push({ content: 'ok' });
    const config = structuredClone(DEFAULTS);
    config.host = fake.host;
    config.memory.capture = 'off';
    const session = createSession({ config, mode: 'chat', cwd, model: 'small' });
    const stdout = new PassThrough() as unknown as NodeJS.WriteStream;
    stdout.columns = 100;
    stdout.rows = 30;
    stdout.resume();
    const app = render(
      createElement(App, {
        session,
        version: 't',
        oneShot: true,
        showBanner: false,
        initialPrompt: commandLineDraft({ typed: 'summarise @notes.md' }),
      }),
      {
        stdout,
        stdin: new PassThrough() as unknown as NodeJS.ReadStream,
        debug: true,
        patchConsole: false,
        exitOnCtrlC: false,
      },
    );
    const end = Date.now() + 4000;
    while (!fake.requests.length && Date.now() < end) await new Promise((r) => setTimeout(r, 30));
    app.unmount();
    const sent = fake.requests.at(-1)?.messages.findLast((m) => m.role === 'user')?.content;
    expect(sent).toContain('the launch is on Tuesday');
  });
});
