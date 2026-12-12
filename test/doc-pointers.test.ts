import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/** Every `docs/….md` path the top-level docs mention, so a pointer to a file that was never written is caught. */
function docPaths(file: string): string[] {
  return [...readFileSync(file, 'utf8').matchAll(/\bdocs\/[\w./-]+\.md\b/g)].map((m) => m[0]);
}

describe('documentation pointers', () => {
  for (const file of ['PLAN.md', 'README.md', 'CLAUDE.md']) {
    it(`${file} points only at docs that exist`, () => {
      expect(docPaths(file).filter((p) => !existsSync(p))).toEqual([]);
    });
  }
});
