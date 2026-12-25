import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseCliArgs } from '../src/cli/args';
import { configCommand } from '../src/cli/config';
import { type Config, DEFAULTS } from '../src/config';

let dir: string;
let logged: string[];
let errors: string[];

/** Runs `quail config <words>` on a fresh copy of the defaults, capturing what it prints. */
function run(...words: string[]): void {
  configCommand(structuredClone(DEFAULTS) as Config, parseCliArgs(['config', ...words]));
}

const file = () => join(dir, 'config.toml');

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'quail-config-cli-'));
  vi.stubEnv('QUAIL_CONFIG_DIR', dir);
  logged = [];
  errors = [];
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void logged.push(a.join(' ')));
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => void errors.push(a.join(' ')));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

describe('quail config set', () => {
  it('writes a number and says it applies to new sessions', () => {
    run('set', 'maxSteps', '60');
    expect(readFileSync(file(), 'utf8')).toMatch(/^maxSteps = 60\b/m);
    expect(logged.join('\n')).toContain('Saved maxSteps = 60.');
    expect(logged.join('\n')).toContain('Applies to new sessions.');
    expect(process.exitCode).toBeUndefined();
  });

  it('writes a dotted key into its table', () => {
    run('set', 'ui.mouse', 'on');
    expect(readFileSync(file(), 'utf8')).toMatch(/\[ui\][\s\S]*^mouse = true\b/m);
  });

  it('joins the remaining words into one text value', () => {
    run('set', 'userName', 'Ada', 'Lovelace');
    expect(readFileSync(file(), 'utf8')).toMatch(/^userName = "Ada Lovelace"/m);
  });

  it('reports a value out of range on stderr, exits 1 and leaves the file as it was', () => {
    writeFileSync(file(), 'maxSteps = 12\n');
    run('set', 'maxSteps', 'lots');
    expect(errors.join('\n')).toContain('Use a whole number from 1 to 10000.');
    expect(process.exitCode).toBe(1);
    expect(readFileSync(file(), 'utf8')).toBe('maxSteps = 12\n');
  });

  it('refuses a model name with spaces, which /model would refuse, and leaves the file as it was', () => {
    writeFileSync(file(), '[models]\ncode = "local/a"\n');
    run('set', 'models.code', 'bad model name');
    expect(errors.join('\n')).toContain('A model name has no spaces.');
    expect(process.exitCode).toBe(1);
    expect(readFileSync(file(), 'utf8')).toBe('[models]\ncode = "local/a"\n');
  });

  it('says which saved voice a new speech engine cannot use, and what it uses instead', () => {
    writeFileSync(file(), '[voice]\nengine = "say"\nname = "Samantha"\n');
    run('set', 'voice.engine', 'caramel');
    expect(logged).toEqual([
      'Saved voice.engine = "caramel". Applies to new sessions. ' +
        'The saved voice name, "Samantha", can\'t be used with caramel: quail will use "caramel-2-female".',
    ]);
  });

  it('asks for a key and a value when either is missing', () => {
    run('set', 'maxSteps');
    expect(errors.join('\n')).toContain('Usage: quail config get <key> | quail config set <key> <value>');
    expect(process.exitCode).toBe(1);
  });
});

describe('quail config get', () => {
  it('prints the value alone, without quotes', () => {
    run('get', 'grounding');
    expect(logged).toEqual([String(DEFAULTS.grounding)]);
    expect(logged[0]).toBe('auto');
    expect(process.exitCode).toBeUndefined();
  });

  it('suggests the dotted key for a bare name', () => {
    run('get', 'mouse');
    expect(errors.join('\n')).toContain('Unknown setting mouse');
    expect(errors.join('\n')).toContain('Did you mean ui.mouse?');
    expect(process.exitCode).toBe(1);
  });

  it('asks for a key when none is given', () => {
    run('get');
    expect(errors.join('\n')).toContain('Usage: quail config get <key> | quail config set <key> <value>');
    expect(process.exitCode).toBe(1);
  });
});

describe('quail config list', () => {
  it('prints every setting under its section heading, with its current value', () => {
    run('list');
    const out = logged.join('\n');
    expect(out).toContain('# Models');
    expect(out).toContain('maxSteps = 30');
    expect(out).toContain('grounding = "auto"');
  });
});
