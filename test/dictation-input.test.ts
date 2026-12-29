import { chmodSync, existsSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULTS } from '../src/config';
import { TextInput } from '../src/ui/input';
import { closedFolder } from './helpers';

/** A terminal Ink can read keys from and draw to. */
function terminal() {
  const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
  stdin.isTTY = true;
  stdin.setRawMode = () => stdin;
  stdin.ref = () => stdin;
  stdin.unref = () => stdin;
  const stdout = new PassThrough() as unknown as NodeJS.WriteStream & { frames: string[] };
  stdout.frames = [];
  stdout.columns = 200;
  stdout.rows = 30;
  const write = stdout.write.bind(stdout);
  stdout.write = ((chunk: string) => {
    stdout.frames.push(String(chunk));
    return write(chunk);
  }) as typeof stdout.write;
  return { stdin, stdout, last: () => stdout.frames.at(-1) ?? '' };
}

function fakeBin(scripts: Record<string, string>) {
  const dir = closedFolder();
  for (const [name, body] of Object.entries(scripts)) {
    writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  }
  vi.stubEnv('PATH', `${dir}:/bin:/usr/bin`);
  return { recReady: () => existsSync(join(dir, 'rec.ready')) };
}

/** The fake recorder's last line: it has set its traps and written the file, so a stop now finishes it. */
const READY = 'touch "$(dirname "$0")/rec.ready"';

/**
 * Waits for a condition instead of a fixed delay: on a loaded machine the fake recorder can take longer than any
 * fixed sleep to start, and a stop that arrives first kills it before its trap is set.
 */
async function until(check: () => boolean, ms = 10_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting for the input box');
    await new Promise((r) => setTimeout(r, 20));
  }
}

const CTRL_T = '\x14';

afterEach(() => {
  vi.unstubAllEnvs();
});

function mount(voice: typeof DEFAULTS.voice, onSubmit = vi.fn()) {
  const t = terminal();
  const app = render(createElement(TextInput, { active: true, onSubmit, voice }), {
    stdin: t.stdin,
    stdout: t.stdout,
    debug: true,
    patchConsole: false,
    exitOnCtrlC: false,
  });
  return { ...t, app, onSubmit };
}

describe('push-to-talk in the input box', { timeout: 30_000 }, () => {
  it('says what to install when the tools are missing', async () => {
    fakeBin({});
    const { stdin, last, app } = mount({ ...DEFAULTS.voice });
    stdin.write(CTRL_T);
    // brew on macOS, the package manager elsewhere (CI runs on Linux).
    await until(() =>
      /brew install sox whisper-cpp|install sox and whisper\.cpp with your package manager/.test(last()),
    );
    app.unmount();
  });

  it('records, transcribes and types the text in at the cursor without sending it', async () => {
    const { recReady } = fakeBin({
      rec: [
        "trap 'exit 0' INT TERM",
        'for a; do case "$a" in *.wav) out="$a";; esac; done',
        'head -c 2000 /dev/zero > "$out"',
        READY,
        'while :; do sleep 0.05; done',
      ].join('\n'),
      'whisper-cli': 'echo " [BLANK_AUDIO]"; echo " the failing test"',
    });
    const model = join(mkdtempSync(join(tmpdir(), 'quail-model-')), 'm.bin');
    writeFileSync(model, 'lmgg');
    const { stdin, last, app, onSubmit } = mount({ ...DEFAULTS.voice, model });
    stdin.write('fix');
    await until(() => last().includes('fix'));
    stdin.write(CTRL_T);
    await until(() => recReady() && last().includes('● Recording'));
    stdin.write('\r');
    await until(() => last().includes('fix the failing test'));
    expect(last()).not.toContain('Recording');
    expect(onSubmit).not.toHaveBeenCalled();
    app.unmount();
  });

  it('esc cancels a recording and leaves the text alone', async () => {
    const { recReady } = fakeBin({
      rec: `trap 'exit 0' INT TERM\n${READY}\nwhile :; do sleep 0.05; done`,
      'whisper-cli': 'echo "should not run"',
    });
    const model = join(mkdtempSync(join(tmpdir(), 'quail-model-')), 'm.bin');
    writeFileSync(model, 'lmgg');
    const { stdin, last, app } = mount({ ...DEFAULTS.voice, model });
    stdin.write('draft');
    await until(() => last().includes('draft'));
    stdin.write(CTRL_T);
    await until(() => recReady() && last().includes('● Recording'));
    stdin.write('\x1b');
    await until(() => !last().includes('Recording'));
    expect(last()).toContain('draft');
    expect(last()).not.toContain('Recording');
    expect(last()).not.toContain('should not run');
    app.unmount();
  });

  /** A private temp folder, so the test can see every audio folder quail makes. */
  function privateTmp() {
    const tmp = mkdtempSync(join(tmpdir(), 'quail-tmp-'));
    vi.stubEnv('TMPDIR', tmp);
    return () => readdirSync(tmp);
  }
  const modelFile = () => {
    const model = join(mkdtempSync(join(tmpdir(), 'quail-model-')), 'm.bin');
    writeFileSync(model, 'lmgg');
    return model;
  };

  it('esc while the recorder is still finishing the file removes the audio', async () => {
    const { recReady } = fakeBin({
      // Takes a moment to finish the file after SIGINT, as sox and ffmpeg do.
      rec: [
        "trap 'sleep 0.3; exit 0' INT",
        "trap 'exit 0' TERM",
        'for a; do case "$a" in *.wav) out="$a";; esac; done',
        'head -c 2000 /dev/zero > "$out"',
        READY,
        'while :; do sleep 0.05; done',
      ].join('\n'),
      'whisper-cli': 'echo "should not run"',
    });
    const model = modelFile();
    const audio = privateTmp();
    const { stdin, last, app } = mount({ ...DEFAULTS.voice, model });
    stdin.write(CTRL_T);
    await until(recReady);
    expect(audio()).toHaveLength(1);
    stdin.write('\r');
    // Esc lands while the recorder is still in its 0.3 s INT trap, finishing the file.
    await new Promise((r) => setTimeout(r, 50));
    stdin.write('\x1b');
    await until(() => audio().length === 0);
    expect(last()).not.toContain('should not run');
    app.unmount();
  });

  it('ctrl+z stops the recording and says so', async () => {
    const { recReady } = fakeBin({
      rec: `trap 'exit 0' INT TERM\n${READY}\nwhile :; do sleep 0.05; done`,
      'whisper-cli': 'echo x',
    });
    const model = modelFile();
    const audio = privateTmp();
    const { stdin, last, app } = mount({ ...DEFAULTS.voice, model });
    stdin.write(CTRL_T);
    await until(() => recReady() && last().includes('● Recording'));
    stdin.write('\x1a');
    await until(() => last().includes('quail was suspended'));
    expect(last()).not.toContain('Recording');
    // The audio folder goes once the stopped recorder has exited.
    await until(() => audio().length === 0);
    app.unmount();
  });
});
