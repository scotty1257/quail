import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// trusted.json lives under QUAIL_DATA_DIR: point it (and HOME) at temp folders so no test reads or writes real trust.
await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'quail-picker-home-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('XDG_CONFIG_HOME', path.join(home, '.config'));
  vi.stubEnv('XDG_DATA_HOME', path.join(home, '.local', 'share'));
  vi.stubEnv('QUAIL_CONFIG_DIR', path.join(home, '.config', 'quail'));
  vi.stubEnv('QUAIL_DATA_DIR', path.join(home, 'data'));
});

import { DEFAULTS } from '../src/config';
import { loadSettings, type TrustNeeds, trustedInstructions, trustedSummary, trustProject } from '../src/settings';
import { TrustPicker } from '../src/ui/trustdialog';
import { shouldOfferTrust, type TrustChoice, trustPickerKey, trustPickerText } from '../src/ui/trustpicker';
import { watchWrites } from './helpers';

const at = vi.hoisted(() => ({ surface: 'terminal' as string }));
vi.mock('../src/util/surface', () => ({ surface: () => at.surface, servesBrowsers: () => {} }));

beforeEach(() => {
  at.surface = 'terminal';
  vi.stubEnv('QUAIL_DATA_DIR', mkdtempSync(join(tmpdir(), 'quail-picker-data-')));
});

const project = (files: Record<string, string> = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'quail-picker-proj-'));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(dir, rel, '..'), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return dir;
};
const settingsOf = (dir: string) => loadSettings(structuredClone(DEFAULTS), dir);
const HOOKED = '[[hooks]]\nevent = "Stop"\ncommand = "./scripts/check.sh"\n';

describe('what a project needs trust for, as data', () => {
  it('lists each need, and says when settings.toml is among them', () => {
    const dir = project({ '.quail/settings.toml': HOOKED, 'AGENTS.md': 'Use tabs.' });
    const s = settingsOf(dir);
    expect(s.trustNeeds?.needs).toEqual([
      '.quail/settings.toml has hooks, checks or allow rules',
      'project instructions AGENTS.md',
    ]);
    expect(s.trustNeeds?.again).toBe(false);
    expect(s.trustNeeds?.caveat).toMatch(/scripts they call/);
    // The string notice is still there for "not now".
    expect(s.untrusted).toContain('/trust');
  });

  it('says where to type /trust, which has no shell beside it in the app or on quail web', () => {
    const dir = project({ 'AGENTS.md': 'Use tabs.' });
    expect(settingsOf(dir).untrusted).toMatch(/until you trust this project: \/trust, or `quail trust` in a shell\.$/);
    for (at.surface of ['app', 'web'])
      expect(settingsOf(dir).untrusted).toMatch(/until you trust this project: type \/trust here\.$/);
  });

  it('says "again" and names the changed file once the trusted project changes', () => {
    const dir = project({ '.quail/settings.toml': HOOKED });
    trustProject(dir);
    writeFileSync(join(dir, '.quail/settings.toml'), `${HOOKED}\n# changed\n`);
    const needs = settingsOf(dir).trustNeeds;
    expect(needs?.again).toBe(true);
    expect(needs?.needs.at(-1)).toMatch(/settings\.toml changed since you last trusted/);
  });

  it('has nothing when the project needs no trust, or is trusted', () => {
    expect(settingsOf(project()).trustNeeds).toBeUndefined();
    const dir = project({ 'AGENTS.md': 'Use tabs.' });
    trustProject(dir);
    expect(settingsOf(dir).trustNeeds).toBeUndefined();
  });

  it('has nothing when settings.toml is broken: trusting would not help', () => {
    const dir = project({ '.quail/settings.toml': 'hooks = [', 'AGENTS.md': 'x' });
    const s = settingsOf(dir);
    expect(s.unreadable).toMatch(/can't read/);
    expect(s.trustNeeds).toBeUndefined();
  });
});

describe('the names a project gives its files', () => {
  it('are shown on one line, what can’t be seen in them written out', () => {
    const s = settingsOf(project({ '.quail/commands/x\u202Egpj\nb.md': 'Do: !`ls`\n' }));
    expect(s.untrusted).toMatch(/^\.quail\/commands\/x\\u202egpj\\nb\.md runs shell commands\. They stay off/);
    expect(s.trustNeeds?.needs).toEqual(['.quail/commands/x\\u202egpj\\nb.md runs shell commands']);
  });

  it('are shown that way once they are trusted too, which `quail trust` prints in a shell', () => {
    const dir = project({
      '.quail/commands/x\u001b[2J\u202Egpj.md': 'Do: !`ls`\n',
      '.agents/skills/a\u202Eb/SKILL.md': '---\nname: ab\ndescription: x\n---\n',
    });
    expect(trustedSummary(trustProject(dir), dir)).toMatch(
      /^Trusted \.quail\/commands\/x\\u001b\[2J\\u202egpj\.md, skill a\\u202eb as they are now/,
    );
  });
});

describe('trusting at the start-up picker', () => {
  it('trusts before the session loads, so instructions load in this session', () => {
    const dir = project({ 'AGENTS.md': 'Use tabs.', '.quail/settings.toml': HOOKED });
    expect(trustedInstructions(dir)).toEqual([]);
    const said = trustedSummary(trustProject(dir), dir, { beforeSession: true });
    const s = settingsOf(dir);
    expect(s.trusted).toBe(true);
    expect(s.untrusted).toBeUndefined();
    expect(s.hooks.some((h) => h.command === './scripts/check.sh')).toBe(true);
    expect(trustedInstructions(dir)).toEqual([{ path: 'AGENTS.md', text: 'Use tabs.' }]);
    expect(said).toContain('AGENTS.md');
    expect(said).not.toMatch(/restart|new session/i);
  });

  it('still says to restart for /trust in a running session', () => {
    const dir = project({ 'AGENTS.md': 'Use tabs.' });
    expect(trustedSummary(trustProject(dir), dir)).toMatch(/new session \(restart quail\)/);
  });
});

describe('when the picker shows', () => {
  const needs: TrustNeeds = { needs: ['project instructions AGENTS.md'], again: false };
  const base = {
    frontEnd: 'ui' as const,
    mode: 'code' as const,
    today: false,
    stdinTTY: true,
    stdoutTTY: true,
    trustNeeds: () => needs,
  };

  it('shows for an interactive chat or code session at a terminal that has needs', () => {
    expect(shouldOfferTrust(base)).toBe(true);
    expect(shouldOfferTrust({ ...base, mode: 'chat' })).toBe(true);
  });

  it('does not show headless, in ask mode, for quail today, off a terminal, or without needs', () => {
    expect(shouldOfferTrust({ ...base, frontEnd: 'headless' })).toBe(false);
    expect(shouldOfferTrust({ ...base, mode: 'ask' })).toBe(false);
    expect(shouldOfferTrust({ ...base, today: true })).toBe(false);
    expect(shouldOfferTrust({ ...base, stdinTTY: false })).toBe(false);
    expect(shouldOfferTrust({ ...base, stdoutTTY: false })).toBe(false);
    expect(shouldOfferTrust({ ...base, trustNeeds: () => undefined })).toBe(false);
    expect(shouldOfferTrust({ ...base, trustNeeds: () => ({ needs: [], again: false }) })).toBe(false);
  });

  it('does not look at the project at all when the run is not interactive', () => {
    const trustNeeds = vi.fn(() => needs);
    shouldOfferTrust({ ...base, frontEnd: 'headless', trustNeeds });
    expect(trustNeeds).not.toHaveBeenCalled();
  });
});

describe('the picker keys', () => {
  const at = (sel: number) => ({ sel, offset: 0 });

  it('starts on "not now", so enter alone never trusts', () => {
    expect(trustPickerKey(at(0), '', { return: true }, 1000)).toEqual({ choose: 'not-now' });
    expect(trustPickerKey(at(0), '', { downArrow: true }, 1000)).toEqual({ state: at(1) });
    expect(trustPickerKey(at(1), '', { return: true }, 1000)).toEqual({ choose: 'trust' });
    expect(trustPickerKey(at(0), '2', {}, 1000)).toEqual({ choose: 'trust' });
  });

  it('ignores keys typed before it appeared', () => {
    expect(trustPickerKey(at(1), '', { return: true }, 10)).toEqual({ state: at(1) });
    expect(trustPickerKey(at(0), '2', {}, 10)).toEqual({ state: at(0) });
  });

  it('esc is not now, even straight away', () => {
    expect(trustPickerKey(at(1), '', { escape: true }, 0)).toEqual({ choose: 'not-now' });
  });

  it('ctrl+c quits quail', () => {
    expect(trustPickerKey(at(1), 'c', { ctrl: true }, 0)).toEqual({ choose: 'quit' });
  });
});

describe('the picker text', () => {
  it('has a title, the needs, the caveat and the old-format note', () => {
    const t = trustPickerText({ needs: ['a', 'b'], again: false, caveat: 'CAVEAT', note: 'NOTE' });
    expect(t.title).toBe('This project wants to run its own setup');
    expect(t.needs).toEqual(['a', 'b']);
    expect(t.notes).toEqual(['CAVEAT', 'NOTE']);
    expect(trustPickerText({ needs: ['a'], again: true }).title).toBe('This project needs your trust again');
  });
});

/** A terminal Ink can read keys from and draw to. */
function terminal() {
  const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
  stdin.isTTY = true;
  stdin.setRawMode = () => stdin;
  stdin.ref = () => stdin;
  stdin.unref = () => stdin;
  const stdout = new PassThrough() as unknown as NodeJS.WriteStream;
  stdout.columns = 120;
  stdout.rows = 40;
  let all = '';
  watchWrites(stdout, (chunk) => {
    all += chunk;
  });
  return { stdin, stdout, text: () => all };
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('the picker on screen', () => {
  async function show() {
    const t = terminal();
    const chosen: TrustChoice[] = [];
    const needs: TrustNeeds = { needs: ['project instructions AGENTS.md'], again: false, caveat: 'CAVEAT' };
    const app = render(createElement(TrustPicker, { needs, onChoose: (c: TrustChoice) => chosen.push(c) }), {
      stdin: t.stdin,
      stdout: t.stdout,
      debug: true,
      patchConsole: false,
      exitOnCtrlC: false,
    });
    await wait(50);
    return { ...t, chosen, app };
  }

  it('shows the needs and the choices, "not now" first', async () => {
    const { text, app } = await show();
    expect(text()).toContain('This project wants to run its own setup');
    expect(text()).toContain('project instructions AGENTS.md');
    expect(text()).toContain('CAVEAT');
    expect(text()).toMatch(/1\. Not now.*\/trust later/);
    expect(text()).toContain('2. Trust this project');
    expect(text()).toContain('↑↓ select · enter confirm · esc not now');
    app.unmount();
  });

  it('trusts on 2 once the grace has passed, and quits on ctrl+c', async () => {
    const { stdin, chosen, app } = await show();
    await wait(200);
    stdin.write('2');
    await wait(50);
    stdin.write('\x03');
    await vi.waitFor(() => expect(chosen).toEqual(['trust', 'quit']), 4000);
    app.unmount();
  });
});
