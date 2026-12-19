import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { describe, expect, it } from 'vitest';
import { explainRouterError, llamaLogPath, loadFailureCause, loadFailureHint } from '../src/llm/llamalog';

/** A router log with one model's failed load, as llama.cpp b12977 writes it. */
function failedLoad(id: string, port: number, errors: string[]): string {
  return [
    `0.06.047.804 I srv          load: spawning server instance with name=${id} on port ${port}`,
    `0.06.047.805 I srv          load:   --alias`,
    `[${port}] 0.00.050.396 I srv  llama_server: initializing ...`,
    ...errors.map((e) => `[${port}] 0.00.052.338 E ${e}`),
    `[${port}] 0.00.052.662 E srv  server_run_i: exiting due to model loading error`,
    `0.06.164.787 I srv           run: instance name=${id} exited with status 1`,
  ].join('\n');
}

describe('loadFailureCause', () => {
  it('gives the telling error line, without the function name or the generic lines around it', () => {
    const log = failedLoad('broken', 54734, [
      "gguf_init_from_reader: invalid magic characters: 'nbj?', expected 'GGUF'",
      'llama_model_load_from_file_impl: failed to load model',
      "cmn  common_init_: failed to load model '/m/broken.gguf'",
    ]);
    expect(loadFailureCause(log, 'broken')).toBe("invalid magic characters: 'nbj?', expected 'GGUF'");
  });

  it('prefers the line naming the cause over an earlier symptom', () => {
    const log = failedLoad('big', 1234, [
      'ggml_metal_synchronize: error: command buffer 3 failed with status 5',
      'error: Insufficient Memory (00000008:kIOGPUCommandBufferCallbackErrorOutOfMemory)',
    ]);
    expect(loadFailureCause(log, 'big')).toBe(
      'error: Insufficient Memory (00000008:kIOGPUCommandBufferCallbackErrorOutOfMemory)',
    );
  });

  it("reads the last attempt for the model and only its server's lines", () => {
    const log = [
      failedLoad('m', 1, ['llama_model_load: error loading model: old cause']),
      failedLoad('other', 2, ['llama_model_load: error loading model: not this one']),
      failedLoad('m', 3, ["llama_model_load: error loading model architecture: unknown model architecture: 'nb4'"]),
    ].join('\n');
    expect(loadFailureCause(log, 'm')).toBe("error loading model architecture: unknown model architecture: 'nb4'");
  });

  it('is undefined when the log has no attempt for the model, or no error from it', () => {
    expect(loadFailureCause('', 'm')).toBeUndefined();
    expect(loadFailureCause(failedLoad('m', 9, []), 'm')).toBeUndefined();
  });
});

describe('loadFailureHint', () => {
  it('says what to do for the causes it knows', () => {
    expect(loadFailureHint("unknown model architecture: 'nb4'")).toMatch(/brew upgrade llama.cpp/);
    expect(loadFailureHint('error: Insufficient Memory')).toMatch(/smaller quant.*-c in \[local\] args/);
    expect(loadFailureHint('invalid magic characters')).toMatch(/download it again from \/model/);
    expect(loadFailureHint('something new')).toBeUndefined();
  });

  it('names the architecture and says an upgrade may not be enough', () => {
    const hint = loadFailureHint("error loading model architecture: unknown model architecture: 'quokka'");
    expect(hint).toMatch(/'quokka' architecture/);
    expect(hint).toMatch(/model card/);
    expect(hint).not.toMatch(/too old/);
  });
});

describe('explainRouterError', () => {
  it("replaces the router's bare failed-to-load answer with the cause from the log", () => {
    mkdirSync(dirname(llamaLogPath()), { recursive: true });
    writeFileSync(llamaLogPath(), failedLoad('x', 7, ['error: Insufficient Memory (oom)']));
    expect(explainRouterError('llama-server 500: model name=x failed to load')).toMatch(
      /^llama-server couldn't load x: error: Insufficient Memory \(oom\)\. The model and its context don't fit/,
    );
  });

  it('leaves any other message alone', () => {
    expect(explainRouterError('llama-server 500: boom')).toBe('llama-server 500: boom');
  });
});
