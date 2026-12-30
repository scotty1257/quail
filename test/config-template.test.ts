import { parse } from 'smol-toml';
import { describe, expect, it } from 'vitest';
import { CONFIG_TEMPLATE, DEFAULTS } from '../src/config';

describe('CONFIG_TEMPLATE', () => {
  // Every example the template offers is meant to be uncommented as-is, so each one must be valid TOML.
  const examples = CONFIG_TEMPLATE.split('\n')
    .map((line) => line.match(/^# ?((?:[\w.-]+|"[^"]+") *=.*)$/)?.[1])
    .filter((line): line is string => line !== undefined);

  it('has examples to check', () => {
    expect(examples.length).toBeGreaterThan(10);
  });

  it.each(examples)('uncomments to valid TOML: %s', (line) => {
    expect(() => parse(line)).not.toThrow();
  });
});

describe('the Covey look', () => {
  // Covey is the one look: a set accent would bring the old purple back.
  it('has no accent settings in the template', () => {
    expect(CONFIG_TEMPLATE).not.toMatch(/^\[theme\]/m);
    expect(CONFIG_TEMPLATE).not.toMatch(/^#?\s*accent2? =/m);
  });
});

describe('the tables of settings in the template', () => {
  /** The examples of one table, uncommented, up to the empty line that ends it. */
  const tableOf = (name: string) => {
    const from = CONFIG_TEMPLATE.indexOf(`\n[${name}]`) + 1;
    expect(from, name).toBeGreaterThan(0);
    const [, ...lines] = CONFIG_TEMPLATE.slice(from, CONFIG_TEMPLATE.indexOf('\n\n', from)).split('\n');
    return parse(lines.map((line) => line.replace(/^# /, '')).join('\n'));
  };

  it.each(['assistant', 'sources', 'share', 'mail', 'images'] as const)(
    'has every key of [%s] with its default',
    (name) => {
      expect(tableOf(name)).toEqual(DEFAULTS[name]);
    },
  );

  it('has the model of the assistant, which is the chat model while it is empty', () => {
    expect(tableOf('models')).toMatchObject({ assistant: DEFAULTS.models.assistant });
    expect(DEFAULTS.models.assistant).toBe('');
  });
});

describe('the default models', () => {
  // One llama-server holds one model: every role on it means nothing swaps, and escalation to heavy is a no-op.
  it('all run on the local llama-server, with semantic memory off', () => {
    for (const role of ['ask', 'chat', 'code', 'heavy', 'fast'] as const)
      expect(DEFAULTS.models[role]).toBe('local/ornith-35b-gguf');
    expect(DEFAULTS.models.embed).toBe('');
    expect(CONFIG_TEMPLATE).toContain('# heavy = "local/ornith-35b-gguf"');
    expect(CONFIG_TEMPLATE).toContain('[local]');
    // The old default heavy model's overrides served only it.
    expect(DEFAULTS.context).toEqual({ default: 131072 });
    expect(DEFAULTS.keepAlive).toEqual({ default: '30m' });
  });

  it('has a [local] example for each default, uncommented as-is', () => {
    const table = CONFIG_TEMPLATE.slice(CONFIG_TEMPLATE.indexOf('\n[local]') + 1);
    const lines = table
      .split('\n')
      .slice(1, 6)
      .map((l) => l.replace(/^# /, '').replace(/\s+#.*$/, ''));
    // The tables with a value per model are empty by default, and have headers and examples of their own.
    expect({ ...parse(lines.join('\n')), ctxSize: {}, batchSize: {} }).toEqual(DEFAULTS.local);
  });
});
