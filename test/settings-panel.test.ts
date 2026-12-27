import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULTS } from '../src/config';
import { CONFIG_FIELDS } from '../src/config/fields';
import { SettingsPanel } from '../src/ui/settings';

/** A terminal Ink can read keys from and draw to. */
function terminal() {
  const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
  stdin.isTTY = true;
  stdin.setRawMode = () => stdin;
  stdin.ref = () => stdin;
  stdin.unref = () => stdin;
  const stdout = new PassThrough() as unknown as NodeJS.WriteStream;
  stdout.columns = 160;
  stdout.rows = 60;
  let all = '';
  const write = stdout.write.bind(stdout);
  stdout.write = ((chunk: string) => {
    all += String(chunk);
    return write(chunk);
  }) as typeof stdout.write;
  return { stdin, stdout, text: () => all };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const DOWN = '\u001B[B';
const ENTER = '\r';
const ESC = '\u001B';

function tempConfig(text: string): string {
  const path = join(mkdtempSync(join(tmpdir(), 'quail-settings-panel-')), 'config.toml');
  writeFileSync(path, text);
  return path;
}

async function mount(path: string, onClose = vi.fn(), config = structuredClone(DEFAULTS)) {
  const t = terminal();
  const app = render(createElement(SettingsPanel, { config, path, width: 160, maxRows: 60, onClose }), {
    stdin: t.stdin,
    stdout: t.stdout,
    debug: true,
    patchConsole: false,
  });
  await wait(50);
  return { ...t, app, onClose };
}

describe('the settings panel', () => {
  it('names ctrl+u while a field is being edited', async () => {
    const { stdin, text, app } = await mount(tempConfig(''));
    stdin.write(ENTER);
    await vi.waitFor(() => expect(text()).toContain('enter save · ctrl+u clear · esc cancel'), 4000);
    app.unmount();
  });

  it('saves nothing for a paste, whose line breaks are no Enter', async () => {
    const path = tempConfig('');
    const { stdin, text, app } = await mount(path);
    const paste = (what: string) => stdin.write(`\x1b[200~${what}\x1b[201~`);
    paste('\r\x15local/one\r');
    await wait(100);
    expect(text()).not.toContain('enter save');
    stdin.write(`${ENTER}\x15`);
    paste('\nlocal/two\r\n');
    await vi.waitFor(() => expect(text()).toContain('local/two'), 4000);
    expect(readFileSync(path, 'utf8')).toBe('');
    stdin.write(ENTER);
    await vi.waitFor(() => expect(readFileSync(path, 'utf8')).toContain('"local/two"'), 4000);
    app.unmount();
  });

  it('draws the title and the Models heading on the first frame', async () => {
    const { text, app } = await mount(tempConfig('[ui]\nfullscreen = true\n'));
    expect(text()).toContain('Settings');
    expect(text()).toContain('Models');
    app.unmount();
  });

  it('turns a bool setting off in config.toml on enter and says when it takes effect', async () => {
    const path = tempConfig('[ui]\nfullscreen = true\n');
    const { stdin, text, app, onClose } = await mount(path);
    const at = CONFIG_FIELDS.findIndex((f) => f.key === 'ui.fullscreen');
    for (let i = 0; i < at; i++) {
      stdin.write(DOWN);
      await wait(10);
    }
    stdin.write(ENTER);
    await wait(80);
    await vi.waitFor(() => expect(readFileSync(path, 'utf8')).toMatch(/\[ui\][^[]*fullscreen = false/), 4000);
    expect(text()).toContain('Takes effect next time quail starts');
    expect(onClose).not.toHaveBeenCalled();
    app.unmount();
  });

  it('toggles a restart setting back on the second enter, though the running config keeps its old value', async () => {
    const path = tempConfig('[ui]\nfullscreen = true\n');
    const { stdin, app } = await mount(path);
    const at = CONFIG_FIELDS.findIndex((f) => f.key === 'ui.fullscreen');
    for (let i = 0; i < at; i++) {
      stdin.write(DOWN);
      await wait(10);
    }
    stdin.write(ENTER);
    // The file starts with `true`, so the second enter counts only once the first has turned it off.
    await vi.waitFor(() => expect(readFileSync(path, 'utf8')).toMatch(/\[ui\][^[]*fullscreen = false/), 4000);
    stdin.write(ENTER);
    await wait(80);
    await vi.waitFor(() => expect(readFileSync(path, 'utf8')).toMatch(/\[ui\][^[]*fullscreen = true/), 4000);
    app.unmount();
  });

  it('shows a restart setting as it was saved when it is opened again, and one enter puts it back', async () => {
    const path = tempConfig('checkpoints = true\n');
    const at = CONFIG_FIELDS.findIndex((f) => f.key === 'checkpoints');
    const config = structuredClone(DEFAULTS);
    /** Opens the panel, goes to the setting, which must read `shown`, and presses enter, which must write `file`. */
    const openAndPressEnter = async (shown: string, file: string) => {
      const { stdin, text, app } = await mount(path, vi.fn(), config);
      for (let i = 0; i < at; i++) {
        stdin.write(DOWN);
        await wait(10);
      }
      const row = new RegExp(`❯ ${CONFIG_FIELDS[at].label} +${shown}`);
      await vi.waitFor(() => expect(text()).toMatch(row), 4000);
      stdin.write(ENTER);
      await vi.waitFor(() => expect(readFileSync(path, 'utf8')).toBe(file), 4000);
      app.unmount();
    };
    await openAndPressEnter('● on', 'checkpoints = false\n');
    // The session still runs with checkpoints on: that is not what the panel is asked about.
    expect(config.checkpoints).toBe(true);
    await openAndPressEnter('○ off', 'checkpoints = true\n');
  });

  it("refuses a voice the speech engine doesn't have, says which it has, and leaves the file alone", async () => {
    const path = tempConfig('[voice]\nname = ""\n');
    const { stdin, text, app } = await mount(path);
    for (let i = 0; i < CONFIG_FIELDS.findIndex((f) => f.key === 'voice.name'); i++) {
      stdin.write(DOWN);
      await wait(10);
    }
    stdin.write(ENTER);
    await vi.waitFor(() => expect(text()).toContain('enter save'), 4000);
    stdin.write('Samantha');
    await vi.waitFor(() => expect(text()).toContain('Samantha█'), 4000);
    stdin.write(ENTER);
    await vi.waitFor(
      () => expect(text()).toContain('"Samantha" is not a Caramel-2 voice: use one of caramel-2-female'),
      4000,
    );
    expect(readFileSync(path, 'utf8')).toBe('[voice]\nname = ""\n');
    app.unmount();
  });

  it('changes the row the arrows moved to, and saves a value typed with its enter, when they arrive in one read', async () => {
    const path = tempConfig('[ui]\nfullscreen = true\nnotifyAfter = 30\n');
    const { stdin, app } = await mount(path);
    const rowOf = (key: string) => CONFIG_FIELDS.findIndex((f) => f.key === key);
    stdin.write(`${DOWN.repeat(rowOf('ui.fullscreen'))}${ENTER}`);
    await vi.waitFor(() => expect(readFileSync(path, 'utf8')).toContain('fullscreen = false'), 4000);
    const ahead = (rowOf('ui.notifyAfter') - rowOf('ui.fullscreen') + CONFIG_FIELDS.length) % CONFIG_FIELDS.length;
    stdin.write(`${DOWN.repeat(ahead)}${ENTER}`);
    await wait(50);
    stdin.write(`5${ENTER}`);
    // The editor opens on what the file says, and the 5 goes after it.
    await vi.waitFor(() => expect(readFileSync(path, 'utf8')).toContain('notifyAfter = 305'), 4000);
    app.unmount();
  });

  // The kitty keyboard protocol tells of them: 9 is a key with Cmd (super), 17 one with Hyper.
  it('leaves the chords with cmd and hyper alone, in the list and in a field', async () => {
    const path = tempConfig('');
    const { stdin, text, app } = await mount(path);
    const chords = async (...keys: string[]) => {
      for (const chord of [9, 17])
        for (const key of keys) {
          stdin.write(`\x1b[${key.charCodeAt(0)};${chord}u`);
          await wait(20);
        }
    };
    await chords(ENTER, ' ');
    expect(text()).not.toContain('enter save');
    stdin.write(ENTER);
    await vi.waitFor(() => expect(text()).toContain('enter save'), 4000);
    stdin.write('\x15');
    await chords('m', ENTER);
    stdin.write('x');
    await vi.waitFor(() => expect(text()).toMatch(/ {2}x█/), 4000);
    expect(text()).not.toMatch(/m█/);
    expect(readFileSync(path, 'utf8')).toBe('');
    app.unmount();
  });

  it('calls onClose on escape', async () => {
    const { stdin, app, onClose } = await mount(tempConfig('[ui]\nfullscreen = true\n'));
    stdin.write(ESC);
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1), 4000);
    app.unmount();
  });
});
