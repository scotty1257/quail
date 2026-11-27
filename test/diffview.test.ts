import { describe, expect, it } from 'vitest';
import { renderDiff, summarizeDiff } from '../src/ui/diffview';

const patch = `diff --git a/src/a.ts b/src/a.ts
index 111..222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,3 +1,3 @@ export
 keep
-old
+new
+added
diff --git a/b.txt b/b.txt
new file mode 100644
--- /dev/null
+++ b/b.txt
@@ -0,0 +1 @@
+hello
`;

describe('diff view', () => {
  it('counts lines per file', () => {
    expect(summarizeDiff(patch)).toEqual({
      files: [
        { path: 'src/a.ts', added: 2, removed: 1 },
        { path: 'b.txt', added: 1, removed: 0 },
      ],
      added: 3,
      removed: 1,
    });
  });
  it('renders a summary and hunks without git plumbing', () => {
    const out = renderDiff(patch).replace(/\x1b\[[0-9;]*m/g, '');
    expect(out).toContain('2 files changed +3 −1');
    expect(out).toContain('▍ src/a.ts');
    expect(out).toContain('+added');
    expect(out).not.toContain('index 111');
    expect(out).not.toContain('+++ b/b.txt');
  });
  it('cuts long patches', () => {
    const big = 'diff --git a/x b/x\n@@ -1 +1,500 @@\n' + Array.from({ length: 500 }, (_, i) => `+l${i}`).join('\n');
    expect(renderDiff(big, 50).replace(/\x1b\[[0-9;]*m/g, '')).toMatch(/… \d+ more lines/);
  });
  it('says when there is nothing', () => {
    expect(renderDiff('').replace(/\x1b\[[0-9;]*m/g, '')).toBe('No changes.');
  });
});
