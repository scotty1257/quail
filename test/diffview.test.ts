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
  it('counts only the real lines it left out, not the newline git ends with', () => {
    const patch = `diff --git a/f.txt b/f.txt\n@@ -0,0 +1,5 @@\n${[0, 1, 2, 3, 4].map((i) => `+line${i}`).join('\n')}\n`;
    const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '');
    // The file header and the hunk line count as shown lines too: 7 in all.
    expect(strip(renderDiff(patch, 4))).toContain('… 3 more lines');
    expect(strip(renderDiff(patch, 6))).toContain('… 1 more line (');
    expect(strip(renderDiff(patch, 7))).not.toContain('more line');
  });
  it('says when there is nothing', () => {
    expect(renderDiff('').replace(/\x1b\[[0-9;]*m/g, '')).toBe('No changes.');
  });
});

describe('diff view edge cases', () => {
  const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '').replace(/\x1b\]8;[^\x07\x1b]*(\x07|\x1b\\)/g, '');
  it('counts a changed line that starts with --- or +++ as content, not a header', () => {
    const p = [
      'diff --git a/notes.md b/notes.md',
      'index 1..2 100644',
      '--- a/notes.md',
      '+++ b/notes.md',
      '@@ -1,2 +1,2 @@',
      '---- old rule',
      '++++ new rule',
      ' keep',
      '',
    ].join('\n');
    expect(summarizeDiff(p).files).toEqual([{ path: 'notes.md', added: 1, removed: 1 }]);
    const out = strip(renderDiff(p));
    expect(out).toContain('---- old rule');
    expect(out).toContain('++++ new rule');
    expect(out).not.toContain('--- a/notes.md');
  });
  it('reads quoted paths as git prints them', () => {
    const p = [
      'diff --git "a/caf\\303\\251 \\"x\\".txt" "b/caf\\303\\251 \\"x\\".txt"',
      'index 1..2 100644',
      '--- "a/caf\\303\\251 \\"x\\".txt"',
      '+++ "b/caf\\303\\251 \\"x\\".txt"',
      '@@ -1 +1 @@',
      '-a',
      '+b',
      '',
    ].join('\n');
    expect(summarizeDiff(p).files).toEqual([{ path: 'café "x".txt', added: 1, removed: 1 }]);
    expect(strip(renderDiff(p))).toContain('▍ café "x".txt');
  });
  it('reads unquoted paths with spaces, even ones containing " b/"', () => {
    const p = ['diff --git a/my b/file.txt b/my b/file.txt', '@@ -1 +1 @@', '-a', '+b', ''].join('\n');
    expect(summarizeDiff(p).files[0].path).toBe('my b/file.txt');
  });
  it('names a renamed file by its new path', () => {
    const p = [
      'diff --git a/old name.txt b/new name.txt',
      'similarity index 100%',
      'rename from old name.txt',
      'rename to new name.txt',
      '',
    ].join('\n');
    expect(summarizeDiff(p).files).toEqual([{ path: 'new name.txt', added: 0, removed: 0 }]);
  });
});
