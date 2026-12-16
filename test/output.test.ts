import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { estimateTokens } from '../src/llm/tokens';
import { capOutput, looksBinary } from '../src/tools/output';
import { tempDir } from './helpers';

const lines = (n: number, w = 40) =>
  Array.from({ length: n }, (_, i) => `line ${String(i + 1).padStart(5)} ${'x'.repeat(w)}`).join('\n');

describe('capOutput', () => {
  it('leaves empty and small output alone', () => {
    expect(capOutput('', { tool: 't', maxTokens: 100, scratchDir: tempDir('cap') })).toEqual({
      text: '',
      capped: false,
    });
    expect(capOutput('small', { tool: 't', maxTokens: 100, scratchDir: tempDir('cap') })).toEqual({
      text: 'small',
      capped: false,
    });
  });

  it('keeps head and tail, says what was cut and saves the whole output', () => {
    const text = lines(3000);
    const r = capOutput(text, { tool: 'run_command', maxTokens: 1000, scratchDir: tempDir('cap') });
    expect(r.capped).toBe(true);
    expect(r.text.startsWith('line     1 ')).toBe(true);
    expect(r.text.trimEnd().endsWith('line  3000 ' + 'x'.repeat(40))).toBe(true);
    expect(r.text).toMatch(
      /\[… lines \d+–\d+ \([\d,]+ characters\) omitted\. Full output \(3,000 lines, [\d,]+ bytes\): .*001-run_command\.txt\. To see them: read_file/,
    );
    expect(readFileSync(r.file!, 'utf8')).toBe(text);
    expect(estimateTokens(r.text)).toBeLessThanOrEqual(1100);
    expect(r.lines).toBe(3000);
  });

  it('is exact at the cap boundary: output at the cap is untouched', () => {
    let text = 'word '.repeat(10);
    const cap = estimateTokens(text);
    expect(capOutput(text, { tool: 't', maxTokens: cap, scratchDir: tempDir('cap') }).capped).toBe(false);
    text += 'word '.repeat(50);
    expect(capOutput(lines(500), { tool: 't', maxTokens: cap, scratchDir: tempDir('cap') }).capped).toBe(true);
  });

  it('never splits a multi-byte character', () => {
    const text = '😀'.repeat(20000);
    const r = capOutput(text, { tool: 't', maxTokens: 500, scratchDir: tempDir('cap') });
    expect(r.capped).toBe(true);
    expect(r.text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    expect(Buffer.from(r.text, 'utf8').toString('utf8')).toBe(r.text);
  });

  it('cuts a single huge line', () => {
    const r = capOutput('a'.repeat(200_000), { tool: 't', maxTokens: 300, scratchDir: tempDir('cap') });
    expect(r.capped).toBe(true);
    expect(r.text.length).toBeLessThan(5000);
    expect(r.text).toMatch(/characters\) omitted|characters omitted/);
  });

  it('normalizes CRLF', () => {
    expect(capOutput('a\r\nb\r\n', { tool: 't', maxTokens: 100, scratchDir: tempDir('cap') }).text).toBe('a\nb\n');
  });

  it('replaces binary output with a note and saves it', () => {
    const bin = 'PK\u0003\u0004\u0000\u0000binary\u0000stuff';
    expect(looksBinary(bin)).toBe(true);
    const r = capOutput(bin, { tool: 'run_command', maxTokens: 100, scratchDir: tempDir('cap') });
    expect(r.text).toMatch(/^\[binary output: \d+ bytes, not shown — saved to .*\]$/);
    expect(existsSync(r.file!)).toBe(true);
  });

  it('uses the tool’s own hint', () => {
    const r = capOutput(lines(3000), {
      tool: 'read_file',
      maxTokens: 800,
      scratchDir: tempDir('cap'),
      hint: 'call read_file again with offset and limit.',
    });
    expect(r.text).toMatch(/To see them: call read_file again with offset and limit\./);
  });
});
