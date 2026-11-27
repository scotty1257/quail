import { parse } from 'smol-toml';
import { describe, expect, it } from 'vitest';
import { CONFIG_TEMPLATE } from '../src/config';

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
