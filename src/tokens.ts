import { createHash } from 'node:crypto';

/** Quick token estimate for text when no tokenizer is at hand (refined per model by calibration). */
export function estimateTokens(text: string, charsPerToken = 3.6): number {
  return Math.ceil(text.length / charsPerToken);
}

export const shortHash = (s: string, n = 16) => createHash('sha256').update(s).digest('hex').slice(0, n);
