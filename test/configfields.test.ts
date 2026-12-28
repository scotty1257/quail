import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULTS, readConfig } from '../src/config';
import {
  CONFIG_FIELDS,
  type ConfigField,
  cycleField,
  fieldValue,
  parseFieldInput,
  saveField,
} from '../src/config/fields';
import { RANGES } from '../src/config/ranges';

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

describe("the assistant's settings", () => {
  const TABLES = ['assistant', 'sources', 'share', 'mail'] as const;
  const keys = [
    'models.assistant',
    ...TABLES.flatMap((table) => Object.keys(DEFAULTS[table]).map((name) => `${table}.${name}`)),
  ];

  it('can each be changed in Settings, and have a sentence that says what they do', () => {
    expect(keys).toHaveLength(21);
    for (const key of keys) expect(field(key).help, key).toMatch(/^[A-Z].*\.$/);
  });

  it('have limits where they are numbers', () => {
    expect(keys.filter((key) => field(key).kind === 'number')).toEqual(['assistant.spendPerDay']);
    expect(RANGES['assistant.spendPerDay']).toEqual([0, 100]);
    expect(parseFieldInput(field('assistant.spendPerDay'), '2.5')).toEqual({ ok: true, value: 2.5 });
    expect(parseFieldInput(field('assistant.spendPerDay'), '101').ok).toBe(false);
  });

  it('are off until the owner turns them on, but for the calendar, which a hosted model may see', () => {
    const on = keys.filter((key) => fieldValue(DEFAULTS, field(key)) === true);
    expect(on).toEqual(['share.calendar']);
    expect(DEFAULTS.assistant.travelBy).toBe('off');
  });

  it('apply now, but for the model', () => {
    const waiting = keys.filter((key) => field(key).applies === 'restart');
    expect(waiting).toEqual(['models.assistant']);
  });

  it('are saved as they were typed when they can be read as times, and refused with what to type when not', () => {
    const save = (text: string, key: string, value: string) => {
      const path = tempFile(text);
      const config = structuredClone(DEFAULTS);
      saveField(path, config, field(key), value);
      expect(fieldValue(config, field(key))).toBe(value);
      return fieldValue(readConfig(path), field(key));
    };
    expect(save('', 'assistant.quietHours', '23:00-6:15')).toBe('23:00-6:15');
    expect(save('[assistant]\nquietHours = "1:00-2:00"\n', 'assistant.quietHours', '')).toBe('');
    expect(save('', 'assistant.digests', '7:15')).toBe('7:15');
    expect(() => save('', 'assistant.quietHours', 'at night')).toThrow(
      '"at night" should be two different times from 0:00 to 23:59, such as "22:00-7:30", or empty for none.',
    );
    expect(() => save('', 'assistant.digests', 'noon')).toThrow(
      '"noon" should be times from 0:00 to 23:59, such as "8:00, 18:00", or empty for none.',
    );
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
    expect(parseFieldInput(field('maxSteps'), '50000')).toEqual({
      ok: false,
      error: 'Use a whole number from 1 to 10000.',
    });
  });
  it('takes every number config.toml may hold, up to the config check’s own limits', () => {
    expect(parseFieldInput(field('maxSteps'), '5000')).toEqual({ ok: true, value: 5000 });
    expect(parseFieldInput(field('ui.notifyAfter'), '7200')).toEqual({ ok: true, value: 7200 });
    for (const [key, [min, max]] of Object.entries(RANGES)) {
      const shown = CONFIG_FIELDS.find((f) => f.key === key);
      if (shown) expect([shown.min, shown.max], key).toEqual([min, max]);
    }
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
  it.each(['models.code', 'models.heavy', 'models.agent', 'models.assistant'])(
    'rejects a name with spaces for %s',
    (key) => {
      const refusal = {
        ok: false,
        error: 'A model name has no spaces. Use one from /model, such as local/ornith-35b-gguf.',
      };
      for (const name of ['bad model name', 'local/old local/new', 'a\tb'])
        expect(parseFieldInput(field(key), name)).toEqual(refusal);
      expect(parseFieldInput(field(key), ' openrouter/qwen/qwen3-coder:free ')).toMatchObject({ ok: true });
    },
  );
  it("accepts an empty subagent model, which means the session's own model", () => {
    expect(parseFieldInput(field('models.agent'), '')).toEqual({ ok: true, value: '' });
  });
  it('accepts an empty assistant model, which means the chat model', () => {
    expect(parseFieldInput(field('models.assistant'), '')).toEqual({ ok: true, value: '' });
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
    expect(() => saveField(p, config, field('ui.notifyAfter'), 99999)).toThrow('Use a whole number from 0 to 86400.');
    expect(readFileSync(p, 'utf8')).toBe(before);
    expect(config.ui.notifyAfter).toBe(DEFAULTS.ui.notifyAfter);
  });

  /** The settings of voice after saving `value`, or the sentence that refused it, for a file holding `text`. */
  const saveVoice = (text: string, key: 'voice.name' | 'voice.rate', value: string | number) => {
    const p = tempFile(text);
    try {
      saveField(p, structuredClone(DEFAULTS), field(key), value);
    } catch (e) {
      expect(readFileSync(p, 'utf8')).toBe(text);
      return (e as Error).message;
    }
    // What was saved is what the next start uses.
    const { voice } = readConfig(p);
    expect(key === 'voice.name' ? voice.name : voice.rate).toBe(value);
    return 'saved';
  };
  it('refuses a voice or a rate the speech engine would not use at the next start, and says what it takes', () => {
    const name = saveVoice('', 'voice.name', 'Samantha');
    expect(name).toMatch(
      /^"Samantha" is not a Caramel-2 voice: use one of caramel-2-female, .*engine = "say" for a macOS voice\.$/,
    );
    expect(saveVoice('[voice]\nengine = "say"\n', 'voice.rate', 7)).toMatch(/^7 is too slow: .*words per minute/);
  });
  it('takes the ones it would use, going by the engine that is saved, not the one that runs', () => {
    expect(saveVoice('', 'voice.name', 'caramel-2-male')).toBe('saved');
    expect(saveVoice('', 'voice.name', '')).toBe('saved');
    // Caramel-2 has no rate, so one meant for say can wait in the file.
    expect(saveVoice('', 'voice.rate', 180)).toBe('saved');
    // The engine was changed in the settings a moment ago; this quail still speaks with caramel.
    expect(saveVoice('[voice]\nengine = "say"\n', 'voice.name', 'Samantha')).toBe('saved');
    expect(saveVoice('[voice]\nengine = "say"\n', 'voice.rate', 180)).toBe('saved');
  });
  it('takes a speaking rate that say can use', () => {
    for (const rate of [0, 1, 2, 50, 180]) {
      expect(saveVoice('[voice]\nengine = "say"\n', 'voice.rate', rate), `${rate}`).toBe('saved');
    }
    expect(saveVoice('[voice]\nengine = "say"\n', 'voice.rate', 49)).toMatch(/^49 is too slow/);
  });

  /** What saving the speech engine says about the other settings of a file holding `text`. */
  const saveEngine = (text: string, engine: 'caramel' | 'say') => {
    const p = tempFile(text);
    const note = saveField(p, structuredClone(DEFAULTS), field('voice.engine'), engine);
    expect(readConfig(p).voice.engine).toBe(engine);
    return note;
  };
  it('says which saved voice or rate a new speech engine cannot use, and what quail uses instead', () => {
    expect(saveEngine('[voice]\nengine = "say"\nname = "Samantha"\nrate = 180\n', 'caramel')).toBe(
      'The saved voice name, "Samantha", can\'t be used with caramel: quail will use "caramel-2-female".',
    );
    // The start says nothing of these: macOS say has no such voice or speed, and goes by the system's.
    expect(saveEngine('[voice]\nname = "caramel-2-male"\nrate = 1.5\n', 'say')).toBe(
      'The saved voice name, "caramel-2-male", can\'t be used with say: quail will use the system voice. ' +
        "The saved speaking rate, 1.5, can't be used with say: quail will use the system rate.",
    );
  });
  it('says nothing about a voice and a rate that suit the engine, or that were wrong before', () => {
    expect(saveEngine('[voice]\nengine = "say"\n', 'caramel')).toBeUndefined();
    expect(saveEngine('[voice]\nengine = "say"\nname = "caramel-2-male"\nrate = 1\n', 'caramel')).toBeUndefined();
    expect(saveEngine('[voice]\nname = ""\nrate = 1\n', 'say')).toBeUndefined();
    const p = tempFile('[voice]\nname = "Samantha"\n');
    expect(saveField(p, structuredClone(DEFAULTS), field('maxSteps'), 40)).toBeUndefined();
    expect(saveField(p, structuredClone(DEFAULTS), field('voice.speak'), true)).toBeUndefined();
  });

  it('saves a setting whatever else is wrong in the file', () => {
    const p = tempFile('[voice]\nname = "Samantha"\n');
    saveField(p, structuredClone(DEFAULTS), field('voice.rate'), 1.5);
    expect(readFileSync(p, 'utf8')).toBe('[voice]\nname = "Samantha"\nrate = 1.5\n');
  });
});
