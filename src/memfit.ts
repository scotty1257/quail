import { totalmem } from 'node:os';

/**
 * Will a model's weights fit in memory? On Apple Silicon the GPU may use only part of the unified memory (about
 * 66–75%; macOS's default Metal limit is about two thirds of RAM on smaller Macs), and the KV cache and runtime
 * need room on top of the weights, so a model is "too big" when its file plus ~15% exceeds two thirds of RAM, and
 * "tight" past 80% of that. On a 24 GB Mac gpt-oss:20b (13.8 GB) runs fully on the GPU; an 18 GB 27B does not.
 */
export type Fit = 'ok' | 'tight' | 'too-big';

export function memoryBudget(ram = totalmem()): number {
  return (ram * 2) / 3;
}

export function modelFit(sizeBytes: number, ram = totalmem()): Fit {
  const need = sizeBytes * 1.15;
  const budget = memoryBudget(ram);
  return need > budget ? 'too-big' : need > budget * 0.8 ? 'tight' : 'ok';
}

export const gb = (n: number) => `${(n / 1e9).toFixed(n >= 1e10 ? 0 : 1)} GB`;

/** A short hint for lists, or '' when it fits comfortably. */
export function fitHint(sizeBytes: number, ram = totalmem()): string {
  const f = modelFit(sizeBytes, ram);
  return f === 'too-big' ? `too big for ${Math.round(ram / 2 ** 30)} GB RAM` : f === 'tight' ? 'tight fit' : '';
}
