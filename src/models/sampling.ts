import type { Sampling } from '../llm/backend';

/** A model's recommended sampling for one request: the temperature and the rest of the sampler settings. */
export type RecommendedSampling = Sampling & { temperature: number };

/**
 * Unsloth's recommended sampling for Qwen4-35B-A3B (the model card for unsloth/Qwen4-35B-A3B-GGUF), which differs
 * with thinking: a thinking reply samples wide (temperature 1.0, top-p 0.95), a direct one tighter (0.7 and 0.8) with
 * a presence penalty against loops. Both cut to the 20 likeliest tokens and turn min-p off; llama-server's own
 * defaults are top-k 40 and min-p 0.05.
 */
export const QWEN4_SAMPLING: { thinking: RecommendedSampling; direct: RecommendedSampling } = {
  thinking: { temperature: 1.0, topP: 0.95, topK: 20, minP: 0 },
  direct: { temperature: 0.7, topP: 0.8, topK: 20, minP: 0, presencePenalty: 1.5 },
};

/** The physical batch a Qwen4 model gets in the models preset (QWEN4_PRESET_LINES). */
export const QWEN4_BATCH = 2048;

/** Whether a GGUF `general.architecture` is Qwen4's (`qwen4exp` in Unsloth's Qwen4-35B-A3B quants). */
export const isQwen4Arch = (arch: string | undefined): boolean => !!arch?.startsWith('qwen4');

/**
 * The keys a Qwen4 model gets in the models preset (src/models/llamastart.ts). The first three read its per-layer token
 * embeddings (the "engram") from the SSD on demand instead of keeping them in memory, as the model card's command
 * does. The physical batch of 2048 reads a 17k-token prompt 14% faster than the default 512 (docs/performance.md,
 * "Qwen4 drafting and batch size"). The sampling keys are the thinking-mode recommendation, as the server's defaults
 * for requests that carry none of their own; quail's requests send theirs each time (localSampling,
 * src/models/local.ts).
 */
export const QWEN4_PRESET_LINES: readonly string[] = [
  'load-mode = mmap',
  'lazy-mode = on',
  'override-tensor = per_layer_token_embd=CPU',
  `ubatch-size = ${QWEN4_BATCH}`,
  'temp = 1.0',
  'top-p = 0.95',
  'top-k = 20',
  'min-p = 0.0',
];
