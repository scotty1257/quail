import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ggufArchitecture, hasMtpLayers } from '../src/models/gguf';
import { gguf } from './gguf-builder';

const dir = mkdtempSync(join(tmpdir(), 'quail-gguf-'));
let n = 0;
const file = (data: Buffer) => {
  const path = join(dir, `m${n++}.gguf`);
  writeFileSync(path, data);
  return path;
};

/** A tokenizer list bigger than the reader's chunk, so the key after it needs several reads. */
const tokens = Array.from({ length: 40_000 }, (_, i) => `token-${i}`);

describe('hasMtpLayers', () => {
  it('finds nextn_predict_layers after the tokenizer arrays', () => {
    const path = file(
      gguf([
        ['general.architecture', { str: 'qwen35' }],
        ['tokenizer.ggml.tokens', { strings: tokens }],
        ['tokenizer.ggml.token_type', { u8s: 200_000 }],
        ['qwen35.nextn_predict_layers', { u32: 1 }],
      ]),
    );
    expect(hasMtpLayers(path)).toBe(true);
  });

  it('is false when the key is 0 or missing', () => {
    expect(hasMtpLayers(file(gguf([['qwen35.nextn_predict_layers', { u32: 0 }]])))).toBe(false);
    expect(hasMtpLayers(file(gguf([['general.architecture', { str: 'llama' }]])))).toBe(false);
  });

  it('stops at the key, so a malformed rest of the file does not matter', () => {
    const head = gguf([['qwen35.nextn_predict_layers', { u32: 2 }]]);
    head.writeBigUInt64LE(5n, 16); // claims five pairs; only one is there
    expect(hasMtpLayers(file(head))).toBe(true);
  });

  it('is false for a missing, truncated, foreign or malformed file', () => {
    expect(hasMtpLayers(join(dir, 'missing.gguf'))).toBe(false);
    expect(hasMtpLayers(file(Buffer.from('gguf')))).toBe(false);
    expect(hasMtpLayers(file(Buffer.from('not a model at all, just some text')))).toBe(false);
    const full = gguf([
      ['tokenizer.ggml.tokens', { strings: tokens }],
      ['qwen35.nextn_predict_layers', { u32: 1 }],
    ]);
    expect(hasMtpLayers(file(full.subarray(0, full.length - 30)))).toBe(false);
    const badType = gguf([['a.b', { u32: 1 }]]);
    badType.writeUInt32LE(99, 24 + 8 + 3); // the pair's type
    expect(hasMtpLayers(file(badType))).toBe(false);
  });
});

describe('ggufArchitecture', () => {
  it('reads general.architecture, wherever it sits in the header', () => {
    expect(ggufArchitecture(file(gguf([['general.architecture', { str: 'inkling2_loop' }]])))).toBe('inkling2_loop');
    const late = gguf([
      ['tokenizer.ggml.tokens', { strings: tokens }],
      ['general.architecture', { str: 'qwen35' }],
    ]);
    expect(ggufArchitecture(file(late))).toBe('qwen35');
  });

  it('is undefined when the key is missing or not a string', () => {
    expect(ggufArchitecture(file(gguf([['qwen35.nextn_predict_layers', { u32: 1 }]])))).toBeUndefined();
    expect(ggufArchitecture(file(gguf([['general.architecture', { u32: 7 }]])))).toBeUndefined();
  });

  it('is undefined for a missing, foreign, truncated or absurdly long value', () => {
    expect(ggufArchitecture(join(dir, 'missing.gguf'))).toBeUndefined();
    expect(ggufArchitecture(file(Buffer.from('not a model at all, just some text')))).toBeUndefined();
    const full = gguf([['general.architecture', { str: 'inkling2_loop' }]]);
    expect(ggufArchitecture(file(full.subarray(0, full.length - 3)))).toBeUndefined();
    expect(ggufArchitecture(file(gguf([['general.architecture', { str: 'x'.repeat(10_000) }]])))).toBeUndefined();
  });
});
