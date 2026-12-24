import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type MatchesCard, readCardDisplay } from '../src/interaction/card';
import { blockedFiles, grepTool, utf16Spans } from '../src/tools/fs';
import { tempDir, toolCtx } from './helpers';

const hasRg = spawnSync('rg', ['--version']).status === 0;

type Result = { output: string; summary?: string; card?: MatchesCard };

const grep = (cwd: string, args: Record<string, string>, ctx: object = toolCtx(cwd)) =>
  grepTool.run(args as never, ctx as never) as Promise<Result>;

/** The stretches each hit highlights, as the letters they cover. */
const marked = (card: MatchesCard | undefined) =>
  card?.files.flatMap((f) => f.hits.map((h) => h.spans?.map(([s, e]) => h.text.slice(s, e))));

/** A folder holding the given files. */
const project = (files: Record<string, string | Buffer>) => {
  const dir = tempDir('grep-card');
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  return dir;
};

/** A context whose rules cover every file under `secrets/`. */
const denying = (cwd: string) => ({
  ...toolCtx(cwd),
  readBlocked: (_tool: string, abs: string) => abs.includes('/secrets/'),
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('utf16Spans', () => {
  it('turns byte offsets into UTF-16 offsets', () => {
    const text = '🦆 naïve 日本語 match';
    const start = Buffer.byteLength('🦆 naïve 日本語 ');
    expect(utf16Spans(text, [[start, start + 5]])).toEqual([[text.indexOf('match'), text.length]]);
    expect(utf16Spans(text, [[0, 4]])).toEqual([[0, 2]]);
  });

  it('drops a span inside a character, past the text it was given, or empty', () => {
    expect(utf16Spans('é!', [[1, 3]])).toEqual([]);
    expect(utf16Spans('é!', [[0, 1]])).toEqual([]);
    expect(utf16Spans('x'.repeat(300), [[400, 403]])).toEqual([]);
    expect(utf16Spans('abc', [[2, 9]])).toEqual([]);
    expect(utf16Spans('abc', [[1, 1]])).toEqual([]);
  });

  it('stops reading the line after the last offset it wants', () => {
    const measured = vi.spyOn(Buffer, 'byteLength');
    expect(utf16Spans('x'.repeat(10_000), [[0, 2]])).toEqual([[0, 2]]);
    expect(measured.mock.calls.length).toBeLessThanOrEqual(2);
  });
});

describe.skipIf(!hasRg)('grep gives a card of its matches', () => {
  it('groups the hits by file and highlights each match, leaving the text as it was', async () => {
    const d = project({ 'a.ts': '  oldName(oldName);\n' });
    const r = await grep(d, { pattern: 'oldName' });
    expect(r.output).toBe('a.ts:1:  oldName(oldName);');
    expect(r.summary).toBe('1 match');
    expect(r.card).toEqual({
      kind: 'matches',
      query: 'oldName',
      files: [
        {
          path: 'a.ts',
          hits: [
            {
              line: 1,
              text: 'oldName(oldName);',
              spans: [
                [0, 7],
                [8, 15],
              ],
            },
          ],
        },
      ],
      total: 1,
    });
    expect(readCardDisplay(r.card)).toEqual(r.card);
  });

  it.each([
    ['accents and CJK', 'naïve 日本語 match here'],
    ['an emoji', '🦆🦆 match'],
    ['a zero-width joiner family and a bidi mark', '👨‍👩‍👧 \u200fx match'],
    ['deep indentation', `${' '.repeat(500)}é match`],
    ['runs of space', 'é    a \t\t match'],
  ])('highlights the right letters after %s', async (_name, line) => {
    const r = await grep(project({ 'a.txt': `${line}\n` }), { pattern: 'match' });
    expect(marked(r.card)).toEqual([['match']]);
  });

  it('highlights a match in a long line, and none past the cut', async () => {
    const line = `é match ${'日'.repeat(2000)} match`;
    const r = await grep(project({ 'a.txt': `${line}\n` }), { pattern: 'match' });
    expect(r.card?.files[0].hits[0].text).toHaveLength(300);
    expect(marked(r.card)).toEqual([['match']]);
  });

  it('gives no highlight to a line rg had to shorten, or one that is not UTF-8', async () => {
    const long = await grep(project({ 'a.txt': `match ${'x'.repeat(20_000)}\n` }), { pattern: 'match' });
    expect(long.card?.files[0].hits[0].text.startsWith('match x')).toBe(true);
    expect(marked(long.card)).toEqual([undefined]);
    const latin1 = await grep(project({ 'a.txt': Buffer.from('caf\xe9 match\n', 'latin1') }), { pattern: 'match' });
    expect(latin1.card?.files[0].hits).toHaveLength(1);
    expect(marked(latin1.card)).toEqual([undefined]);
  });

  it('names the file when one file was searched', async () => {
    const d = project({ 'src/a.ts': 'oldName\n' });
    const r = await grep(d, { pattern: 'oldName', path: 'src/a.ts' });
    expect(r.output).toBe('1:oldName');
    expect(r.card?.files[0].path).toBe('src/a.ts');
  });

  it('leaves a file the rules cover out of the card and its counts', async () => {
    const d = project({ 'a.ts': 'TOKEN=ok\n', 'secrets/s.env': 'TOKEN=abc\n'.repeat(80) });
    const r = await grep(d, { pattern: 'TOKEN' }, denying(d));
    expect(r.output.split('\n')[0]).toBe('a.ts:1:TOKEN=ok');
    expect(r.summary).toBe('1 match');
    expect(r.card).toEqual({
      kind: 'matches',
      query: 'TOKEN',
      files: [{ path: 'a.ts', hits: [{ line: 1, text: 'TOKEN=ok', spans: [[0, 5]] }] }],
      total: 1,
    });
  });

  it('converts no positions for the matches the card leaves out', async () => {
    const files = Object.fromEntries([0, 1, 2, 3, 4, 5].map((f) => [`f${f}.ts`, 'match\n'.repeat(45)]));
    const covered = `${'x'.repeat(2000)} match\n`.repeat(40);
    const d = project({ ...files, 'secrets/s.txt': covered });
    const measured = vi.spyOn(Buffer, 'byteLength');
    await grep(d, { pattern: 'match' }, denying(d));
    // Five characters for each of the 200 hits kept.
    expect(measured.mock.calls.length).toBeLessThan(1100);
  });

  it('says its total is not complete when a file could not be read', async () => {
    const d = project({ 'a.ts': 'oldName\n', 'b.ts': 'oldName\n' });
    chmodSync(join(d, 'b.ts'), 0o000);
    const r = await grep(d, { pattern: 'oldName' });
    expect(r.output).toContain("(couldn't read: b.ts)");
    expect(r.card).toMatchObject({ total: 1, partial: true });
  });

  it('gives no card when nothing matched, or everything that did is covered', async () => {
    const d = project({ 'secrets/s.env': 'TOKEN=abc\n' });
    expect((await grep(d, { pattern: 'nothing' })).card).toBeUndefined();
    expect((await grep(d, { pattern: 'TOKEN' }, denying(d))).card).toBeUndefined();
  });

  it('counts what the 200-line cap left out', async () => {
    const files = Object.fromEntries([0, 1, 2, 3, 4, 5].map((f) => [`f${f}.ts`, 'oldName\n'.repeat(45)]));
    const { card } = await grep(project(files), { pattern: 'oldName' });
    expect(card?.total).toBe(270);
    expect(card?.more).toBe(70);
    expect(card?.partial).toBeUndefined();
  });

  it('says its total is not complete when a file had more matches than were read', async () => {
    const { card } = await grep(project({ 'a.ts': 'oldName\n'.repeat(80) }), { pattern: 'oldName' });
    expect(card).toMatchObject({ total: 50, partial: true });
  });

  it('has a card after the retry ignoring case and the plain-text retry', async () => {
    const d = project({ 'a.ts': 'UserId(\n' });
    const loose = await grep(d, { pattern: 'userid' });
    expect(loose.output).toBe('No matches with that exact case. Matches ignoring case:\na.ts:1:UserId(');
    expect(marked(loose.card)).toEqual([['UserId']]);
    const plain = await grep(d, { pattern: 'userid(' });
    expect(marked(plain.card)).toEqual([['UserId(']]);
  });
});

describe('grep without rg gives a card too', () => {
  it('has the matches and no highlights', async () => {
    const d = project({ 'a.ts': '  oldName\n', 'secrets/s.env': 'oldName\n' });
    vi.stubEnv('PATH', '');
    const r = await grep(d, { pattern: 'oldName' }, denying(d));
    expect(r.output.split('\n')[0]).toBe('a.ts:1:  oldName');
    expect(r.summary).toBe('1 match');
    expect(r.card).toEqual({
      kind: 'matches',
      query: 'oldName',
      files: [{ path: 'a.ts', hits: [{ line: 1, text: 'oldName' }] }],
      total: 1,
    });
  });

  it('says its total is not complete when it skipped a file as too large, leaving the text as it was', async () => {
    const d = project({ 'a.ts': 'oldName\n', 'big.txt': `oldName\n${'x'.repeat(2_000_000)}` });
    vi.stubEnv('PATH', '');
    const r = await grep(d, { pattern: 'oldName' });
    expect(r.output).toBe('a.ts:1:oldName');
    expect(r.card).toMatchObject({ total: 1, partial: true });
  });

  it('keeps its total complete when the file too large to search is one the rules cover', async () => {
    const d = project({ 'a.ts': 'oldName\n', 'secrets/big.txt': `oldName\n${'x'.repeat(2_000_000)}` });
    vi.stubEnv('PATH', '');
    const r = await grep(d, { pattern: 'oldName' }, denying(d));
    expect(r.output).toBe('a.ts:1:oldName');
    expect(r.card).not.toHaveProperty('partial');
    const unchecked = {
      ...toolCtx(d),
      readBlocked: () => {
        throw new Error('no rules');
      },
    };
    expect(blockedFiles(unchecked).covers(join(d, 'a.ts'))).toBe(true);
  });

  it('says its total is not complete when it stopped at the cap', async () => {
    const d = project({ 'a.ts': 'oldName\n'.repeat(250) });
    vi.stubEnv('PATH', '');
    expect((await grep(d, { pattern: 'oldName' })).card).toMatchObject({ total: 200, partial: true });
  });
});
