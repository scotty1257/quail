import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULTS } from '../src/config';
import {
  CONFIG_FIELDS,
  type ConfigField,
  cycleField,
  fieldValue,
  parseFieldInput,
  saveField,
} from '../src/config/fields';

function field(key: string): ConfigField {
  const found = CONFIG_FIELDS.find((f) => f.key === key);
  if (!found) throw new Error(`no field ${key}`);
  return found;
}

function tempFile(text?: string): string {
  const p = join(mkdtempSync(join(tmpdir(), 'quail-configfields-')), 'config.toml');
  if (text !== undefined) writeFileSync(p, text);
  return p;
}

describe('CONFIG_FIELDS', () => {
  it('has no accent settings', () => {
    expect(CONFIG_FIELDS.filter((f) => f.key.startsWith('theme.'))).toEqual([]);
  });

  it('has a default in DEFAULTS of the kind the field declares', () => {
    for (const f of CONFIG_FIELDS) {
      const value = fieldValue(DEFAULTS, f);
      const expected = f.kind === 'bool' ? 'boolean' : f.kind === 'number' ? 'number' : 'string';
      expect(typeof value, f.key).toBe(expected);
    }
  });
  it('has choice defaults that are among the choices', () => {
    for (const f of CONFIG_FIELDS.filter((f) => f.kind === 'choice')) {
      expect(f.choices, f.key).toContain(fieldValue(DEFAULTS, f));
    }
  });
});

describe('parseFieldInput', () => {
  it('reads on and off words as booleans, in any case', () => {
    expect(parseFieldInput(field('ui.mouse'), 'on')).toEqual({ ok: true, value: true });
    expect(parseFieldInput(field('ui.mouse'), 'NO')).toEqual({ ok: true, value: false });
  });
  it('rejects a word that is not a boolean', () => {
    expect(parseFieldInput(field('ui.mouse'), 'maybe')).toEqual({ ok: false, error: expect.any(String) });
  });
  it('rejects a number outside its range', () => {
    expect(parseFieldInput(field('maxSteps'), '5000')).toEqual({
      ok: false,
      error: 'Use a whole number from 1 to 1000.',
    });
  });
  it('rejects a number that is not whole', () => {
    expect(parseFieldInput(field('maxSteps'), '2.5')).toEqual({ ok: false, error: expect.any(String) });
  });
  it('accepts a whole number inside its range', () => {
    expect(parseFieldInput(field('maxSteps'), ' 60 ')).toEqual({ ok: true, value: 60 });
  });
  it('rejects text that is not a number', () => {
    expect(parseFieldInput(field('maxSteps'), 'lots')).toEqual({ ok: false, error: expect.any(String) });
  });
  it('rejects an empty model name', () => {
    expect(parseFieldInput(field('models.code'), '  ')).toEqual({
      ok: false,
      error: 'Name a model, such as local/ornith-35b-gguf.',
    });
  });
  it.each(['models.code', 'models.heavy', 'models.agent'])('rejects a name with spaces for %s', (key) => {
    const refusal = {
      ok: false,
      error: 'A model name has no spaces. Use one from /model, such as local/ornith-35b-gguf.',
    };
    for (const name of ['bad model name', 'local/old local/new', 'a\tb'])
      expect(parseFieldInput(field(key), name)).toEqual(refusal);
    expect(parseFieldInput(field(key), ' openrouter/qwen/qwen3-coder:free ')).toMatchObject({ ok: true });
  });
  it("accepts an empty subagent model, which means the session's own model", () => {
    expect(parseFieldInput(field('models.agent'), '')).toEqual({ ok: true, value: '' });
  });
  it('accepts an empty value for other text fields', () => {
    expect(parseFieldInput(field('userName'), '')).toEqual({ ok: true, value: '' });
  });
  it('rejects a choice that is not offered', () => {
    expect(parseFieldInput(field('web.provider'), 'bing')).toEqual({ ok: false, error: expect.any(String) });
    expect(parseFieldInput(field('web.provider'), 'brave')).toEqual({ ok: true, value: 'brave' });
  });
});

describe('cycleField', () => {
  it('flips a boolean', () => {
    expect(cycleField(field('ui.mouse'), false)).toBe(true);
    expect(cycleField(field('ui.mouse'), true)).toBe(false);
  });
  it('moves a choice forward and wraps', () => {
    expect(cycleField(field('grounding'), 'auto')).toBe('always');
    expect(cycleField(field('grounding'), 'always')).toBe('off');
  });
  it('moves a choice backward and wraps', () => {
    expect(cycleField(field('grounding'), 'off', -1)).toBe('always');
    expect(cycleField(field('grounding'), 'always', -1)).toBe('auto');
  });
});

describe('saveField', () => {
  it('writes a section key, and leaves a restart setting alone in the running config', () => {
    const p = tempFile('[ui]\nfullscreen = true\n');
    const config = structuredClone(DEFAULTS);
    saveField(p, config, field('ui.mouse'), true);
    expect(readFileSync(p, 'utf8')).toBe('[ui]\nfullscreen = true\nmouse = true\n');
    // A restart setting read mid-session (tools.surface, think) would otherwise change the cached prompt prefix.
    expect(config.ui.mouse).toBe(DEFAULTS.ui.mouse);
  });
  it('sets a setting that applies now on the running config too', () => {
    const p = tempFile('');
    const config = structuredClone(DEFAULTS);
    saveField(p, config, field('voice.speak'), true);
    expect(readFileSync(p, 'utf8')).toBe('[voice]\nspeak = true\n');
    expect(config.voice.speak).toBe(true);
  });
  it('writes a top-level key and sets it on the config', () => {
    const p = tempFile('maxSteps = 30\n');
    const config = structuredClone(DEFAULTS);
    saveField(p, config, field('maxSteps'), 60);
    expect(readFileSync(p, 'utf8')).toBe('maxSteps = 60\n');
    expect(config.maxSteps).toBe(60);
  });
  it('throws and leaves the file and the config unchanged for an invalid value', () => {
    const before = '[ui]\nnotifyAfter = 20\n';
    const p = tempFile(before);
    const config = structuredClone(DEFAULTS);
    expect(() => saveField(p, config, field('ui.notifyAfter'), 99999)).toThrow('Use a whole number from 0 to 3600.');
    expect(readFileSync(p, 'utf8')).toBe(before);
    expect(config.ui.notifyAfter).toBe(DEFAULTS.ui.notifyAfter);
  });
});
