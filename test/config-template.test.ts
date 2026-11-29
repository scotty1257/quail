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

describe('the default heavy model', () => {
  // qwen3.8:27b-mlx (18 GB) ran out of memory on a 24 GB Mac, whose GPU gets about 16 GB.
  it('fits on a 24 GB Mac', () => {
    expect(DEFAULTS.models.heavy).toBe('gpt-oss:20b');
    expect(CONFIG_TEMPLATE).toContain('# heavy = "gpt-oss:20b"');
    expect(CONFIG_TEMPLATE).not.toContain('qwen3.8');
  });
});
