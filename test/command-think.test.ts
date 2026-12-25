import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { loadAgents } from '../src/custom/agents';
import { expandCommand, loadCommands } from '../src/custom/commands';
import { cmdAgents } from '../src/interaction/slash/general';
import type { CommandContext } from '../src/interaction/slash/host';
import { pinForTurn } from '../src/interaction/turnpins';
import type { Think } from '../src/llm/backend';
import { agentsDir, commandsDir } from '../src/paths';

/** The `think:` line in the file of a custom command or an agent (#481). */

let cwd: string;
beforeEach(() => {
  vi.stubEnv('QUAIL_CONFIG_DIR', mkdtempSync(join(tmpdir(), 'quail-think-config-')));
  vi.stubEnv('QUAIL_DATA_DIR', mkdtempSync(join(tmpdir(), 'quail-think-data-')));
  cwd = mkdtempSync(join(tmpdir(), 'quail-think-cwd-'));
  for (const dir of [commandsDir(), agentsDir()]) mkdirSync(dir, { recursive: true });
});
afterEach(() => vi.unstubAllEnvs());

const file = (line: string) => `---\ndescription: Plan it\n${line}\n---\nPlan the work.\n`;
const command = (line: string) => {
  writeFileSync(join(commandsDir(), 'plan-it.md'), file(line));
  return loadCommands(cwd)[0];
};
const agent = (line: string) => {
  writeFileSync(join(agentsDir(), 'planner.md'), file(line));
  return loadAgents(cwd).find((a) => a.name === 'planner')!;
};

const WORDS = [
  ['off', false],
  ['low', 'low'],
  ['medium', 'medium'],
  ['high', 'high'],
  ['"high"', 'high'],
  ['High # slow', 'high'],
  ['true', true],
  ['false', false],
] as const;

describe('what think: takes in a file', () => {
  it.each(WORDS)('think: %s, in a command and in an agent', (word, asked) => {
    expect(command(`think: ${word}`)).toMatchObject({ think: asked });
    expect(agent(`think: ${word}`)).toMatchObject({ think: asked });
  });

  it.each(['maximum', 'very high', '3'])(
    'leaves the setting alone for %s, and names it with what may stand there',
    async (word) => {
      const cmd = command(`think: ${word}`);
      expect(cmd.think).toBeUndefined();
      const { notice } = await expandCommand(cmd, '', cwd);
      expect(notice).toBe(
        `\`think: ${word}\` in ${join(commandsDir(), 'plan-it.md')} is ignored: write off, low, medium, high, true or false.`,
      );
      const planner = agent(`think: ${word}`);
      expect(planner.think).toBeUndefined();
      const say = vi.fn();
      cmdAgents({ host: { session: () => ({ cwd, tools: [] }), say }, arg: '' } as unknown as CommandContext);
      expect(say.mock.calls[0][0]).toContain(
        `\`think: ${word}\` in its file is ignored: write off, low, medium, high, true or false.`,
      );
    },
  );

  it('names the file on one line, as it is written', async () => {
    writeFileSync(join(commandsDir(), 'plan\nit.md'), file('think: maximum'));
    const { notice } = await expandCommand(loadCommands(cwd)[0], '', cwd);
    expect(notice).toContain(`in ${join(commandsDir(), 'plan\\nit.md')} is ignored`);
  });

  it('says nothing about a file without the line, or with one it knows', async () => {
    expect((await expandCommand(command('model: big'), '', cwd)).notice).toBeUndefined();
    expect((await expandCommand(command('think: low'), '', cwd)).notice).toBeUndefined();
  });

  it('names both a word it does not know and shell parts left out for want of trust', async () => {
    mkdirSync(join(cwd, '.quail', 'commands'), { recursive: true });
    writeFileSync(join(cwd, '.quail', 'commands', 'plan-it.md'), `${file('think: maximum')}!\`ls\`\n`);
    const { notice } = await expandCommand(loadCommands(cwd)[0], '', cwd);
    expect(notice).toContain('think: maximum');
    expect(notice).toContain('ran without its shell commands');
  });
});

describe('the level a turn gets from it', () => {
  /** What the turn thinks with, on a session that thinks at `own`. */
  function turnOn(model: string, think: Think, saved?: Config['thinking']['models']) {
    const config = structuredClone(DEFAULTS);
    config.thinking.models = saved ?? {};
    const base = { config, mode: 'code', model: 'small', think: 'medium', save: vi.fn(), sendsOutTo: () => undefined };
    const s = base as unknown as Session;
    const { unpin } = pinForTurn(s, { model, think });
    const during = s.think;
    unpin();
    expect(s.think).toBe('medium');
    return during;
  }

  it('is the level the file names, where the model takes it', () => {
    expect(turnOn('gpt-oss:20b', 'low')).toBe('low');
    expect(turnOn('gpt-oss:20b', 'high')).toBe('high');
    expect(turnOn('big', false)).toBe(false);
  });

  it('is the nearest one the model takes, as for a level saved in config.toml', () => {
    expect(turnOn('big', 'medium')).toBe('high'); // off or on
    expect(turnOn('gpt-oss:20b', false)).toBe('low'); // it always thinks
  });

  it('is for true what /think on gives: the level saved for the model, else high', () => {
    expect(turnOn('gpt-oss:20b', true)).toBe('high');
    expect(turnOn('gpt-oss:20b', true, { 'gpt-oss:20b': 'medium' })).toBe('medium');
  });
});
