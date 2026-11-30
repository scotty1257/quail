import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Diagnostic } from './protocol';

/**
 * Which TypeScript errors quail shows after an edit in a project that never configured TypeScript. Without a
 * tsconfig.json or jsconfig.json the server checks the file in an "inferred project" with its own defaults, which are
 * strict: in the eval, ornith-1.5:9b was shown `'req.user' is possibly 'undefined'` (ts 18048) 16 times, missing
 * `@types/node` (ts 2591) 12 times and excess properties (ts 2353) 6 times, in code that ran and passed its tests.
 * Small models chase errors like these instead of the task, so only errors that are almost always real bugs go back.
 */

/**
 * Whether `file` belongs to a configured TypeScript project: a tsconfig.json or jsconfig.json in its folder or any
 * folder above it, the same walk the server makes. A project that has one asked for its checks and sees all of them.
 */
export function hasTsConfig(file: string): boolean {
  let dir = dirname(file);
  for (;;) {
    if (existsSync(join(dir, 'tsconfig.json')) || existsSync(join(dir, 'jsconfig.json'))) return true;
    const up = dirname(dir);
    if (up === dir) return false;
    dir = up;
  }
}

/**
 * Error codes that name a real mistake whatever the compiler settings: an unknown name (2304, 2552), a wrong
 * argument count (2554, 2555), an import of something the module doesn't export (2305, 2724, 2614), and a property
 * that doesn't exist on a known type (2339, 2551; the hallucinated-member mistake apiHints also targets).
 */
const REAL_BUG_CODES = new Set([2304, 2552, 2554, 2555, 2305, 2724, 2614, 2339, 2551]);

/** Whether one diagnostic is a high-confidence error (see REAL_BUG_CODES; 1xxx are syntax errors). */
function isHighConfidence(d: Diagnostic): boolean {
  const code = Number(d.code);
  if (!Number.isInteger(code) || code <= 0) return false;
  if (code >= 1000 && code < 2000) return true;
  // A missing relative import is a typo or a file not written yet; a missing package is usually just missing types.
  if (code === 2307) return /module '\.\.?\//.test(d.message);
  // `const o = {}; o.x = 1` runs fine; TypeScript only objects because the literal's type is fixed at `{}`.
  if (code === 2339) return !/on type '\{\}'/.test(d.message);
  return REAL_BUG_CODES.has(code);
}

/** The errors among `diags` worth showing a model in an unconfigured project, in their order. */
export function highConfidenceErrors(diags: Diagnostic[]): Diagnostic[] {
  return diags.filter(isHighConfidence);
}
