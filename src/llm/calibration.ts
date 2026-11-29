import { existsSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir } from '../paths';
import { writePrivateFile } from '../privatefs';

/**
 * Numbers quail learns about each model on this machine and keeps between runs:
 * - coldPrefill: tokens per ms when nothing is cached (to estimate cache reuse on servers that don't report it)
 * - charsPerToken: by content kind, for token budgets without a tokenizer
 * - contextBudget: the deepest context at which the model still recalls facts (`quail bench context`)
 * - thinkToggle: whether the model's template re-reads the prompt when thinking is switched per step (src/agent/think.ts)
 */
export type ContentKind = 'code' | 'json' | 'prose';

export interface ModelCalibration {
  coldPrefill?: { tokPerMs: number; samples: number };
  charsPerToken?: Partial<Record<ContentKind, { ratio: number; samples: number }>>;
  contextBudget?: { tokens: number; measuredAt: string; kv?: string; depths: Record<string, number> };
  thinkToggle?: ThinkToggle;
}

/**
 * What quail has seen when the think flag flipped between two steps: `hits` counts detections of a full re-read since
 * the last clean toggle, and `breaksCache` is set once there are enough of them to trust.
 */
export interface ThinkToggle {
  breaksCache: boolean;
  hits: number;
  measuredAt: string;
}

interface CalibrationFile {
  version: 1;
  models: Record<string, ModelCalibration>;
}

const path = () => join(dataDir(), 'calibration.json');
let cache: { file: string; data: CalibrationFile } | undefined;

function load(): CalibrationFile {
  const file = path();
  if (cache?.file === file) return cache.data;
  let data: CalibrationFile = { version: 1, models: {} };
  try {
    if (existsSync(file)) {
      const j = JSON.parse(readFileSync(file, 'utf8')) as CalibrationFile;
      if (j?.version === 1 && j.models) data = j;
    }
  } catch {
    // A corrupt file is just recalibrated.
  }
  cache = { file, data };
  return data;
}

function save() {
  const file = path();
  try {
    const tmp = `${file}.${process.pid}.tmp`;
    writePrivateFile(tmp, JSON.stringify(load(), null, 2));
    renameSync(tmp, file);
  } catch {
    // Calibration is an optimisation; never fail a request over it.
  }
}

export function calibration(model: string): ModelCalibration {
  return load().models[model] ?? {};
}

/** Every model with calibration data, for reports like `quail doctor`. */
export function allCalibrations(): Record<string, ModelCalibration> {
  return load().models;
}

export function updateCalibration(model: string, f: (c: ModelCalibration) => ModelCalibration) {
  const data = load();
  data.models[model] = f(data.models[model] ?? {});
  save();
}

/** Running mean that settles after ~20 samples and then tracks drift. */
export const blend = (old: number | undefined, samples: number, value: number) =>
  old === undefined ? value : old + (value - old) / Math.min(samples + 1, 20);

/** Record a fully cold prefill (nothing cached) of `tokens` in `ms`. Short prompts are too noisy to count. */
export function recordColdPrefill(model: string, tokens: number, ms: number) {
  if (tokens < 256 || ms <= 0) return;
  const rate = tokens / ms;
  updateCalibration(model, (c) => {
    const n = c.coldPrefill?.samples ?? 0;
    return { ...c, coldPrefill: { tokPerMs: blend(c.coldPrefill?.tokPerMs, n, rate), samples: n + 1 } };
  });
}

/** Forget the in-memory copy (tests switch QUAIL_DATA_DIR). */
export function resetCalibrationCache() {
  cache = undefined;
}
