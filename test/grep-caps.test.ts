import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { grepTool, shrinkRgLine } from '../src/tools/fs';
import { tempDir, toolCtx } from './helpers';

/** These cases exercise the ripgrep path; the CI machine has no `rg`, and the fallback words its notes differently. */
const hasRg = spawnSync('rg', ['--version']).status === 0;

const grep = (cwd: string, args: Record<string, string>) =>
  grepTool.run(args as never, toolCtx(cwd) as never) as Promise<{
    output: string;
    summary?: string;
    isError?: boolean;
  }>;

describe.skipIf(!hasRg)('grep says when it cut the results (#250)', () => {
  it('names a file with more than 50 matches', async () => {
    const d = tempDir('cap-file');
    writeFileSync(join(d, 'a.ts'), 'oldName();\n'.repeat(80));
    const r = await grep(d, { pattern: 'oldName' });
    expect(r.output).toContain('a.ts had more than 50 matches; only the first 50 of each are shown');
    expect(r.output).toContain('Narrow it');
    expect(r.output.split('\n').filter((l) => /^a\.ts:\d+:/.test(l))).toHaveLength(50);
  });

  it('says how many of the total it shows past 200 lines', async () => {
    const d = tempDir('cap-total');
    for (let f = 0; f < 6; f++) writeFileSync(join(d, `f${f}.ts`), 'oldName();\n'.repeat(45));
    const r = await grep(d, { pattern: 'oldName' });
    expect(r.output).toContain('Showing the first 200 of 270 matches.');
  });

  it('adds no note when the caps are not reached, even at exactly 50 in a file', async () => {
    const d = tempDir('cap-none');
    writeFileSync(join(d, 'a.ts'), 'oldName();\n'.repeat(50));
    const r = await grep(d, { pattern: 'oldName' });
    expect(r.output).not.toMatch(/Narrow|Showing the first|more than/);
  });

  it('says so for the plain-text retry too', async () => {
    const d = tempDir('cap-plain');
    writeFileSync(join(d, 'a.ts'), 'oldName(\n'.repeat(80));
    const r = await grep(d, { pattern: 'oldName(' });
    expect(r.output).toContain("isn't a valid regex");
    expect(r.output).toContain('more than 50 matches');
  });
});

describe.skipIf(!hasRg)('grep with a huge matching line (#251)', () => {
  it('returns the matches and cuts the long line', async () => {
    const d = tempDir('long-line');
    writeFileSync(join(d, 'app.ts'), 'export function needle() {}\n');
    writeFileSync(join(d, 'bundle.js'), `var needle=1;${'x=1;'.repeat(3_000_000)}\n`);
    const r = await grep(d, { pattern: 'needle' });
    expect(r.isError).toBeFalsy();
    expect(r.output).toContain('app.ts:1:export function needle() {}');
    expect(r.output).toMatch(/bundle\.js:1:var needle=1;x=1;/);
    expect(r.output.length).toBeLessThan(2000);
    expect(r.output).not.toContain('further along');
  });

  it('says when the match is further along a line too long to be read whole', async () => {
    const d = tempDir('far-match');
    writeFileSync(join(d, 'bundle.js'), `var a=1;${'x=1;'.repeat(3_000_000)}needle=1;${'y=1;'.repeat(100)}\n`);
    const { output } = await grep(d, { pattern: 'needle' });
    expect(output).toMatch(
      /^bundle\.js:1:var a=1;[x=1;]+… \[the match is further along this line, at byte 12,000,008\]$/,
    );
    expect(output.length).toBeLessThan(350);
  });

  it('keeps a long line with many hits, and a normal file beside it', async () => {
    const d = tempDir('many-hits');
    writeFileSync(join(d, 'app.ts'), 'export function needle() {}\n');
    writeFileSync(join(d, 'bundle.js'), `\nvar a;\n${'needle=1;'.repeat(100_000)}\n`);
    const r = await grep(d, { pattern: 'needle' });
    expect(r.output).toContain('app.ts:1:export function needle() {}');
    expect(r.output).toMatch(/bundle\.js:3:needle=1;needle=1;/);
    expect(r.output).not.toContain('No matches');
  });

  it('shrinkRgLine keeps the path and the start of the text, and shows "?" without a line number', () => {
    const head = '{"type":"match","data":{"path":{"text":"a\\\\b.js"},"lines":{"text":"var \\"q\\"=1;xxxx\\';
    const line = JSON.parse(shrinkRgLine(head, '42') as string);
    expect(line.data.path.text).toBe('a\\b.js');
    expect(line.data.line_number).toBe(42);
    expect(line.data.lines.text).toBe('var "q"=1;xxxx');
    expect(JSON.parse(shrinkRgLine(head, undefined) as string).data.line_number).toBe('?');
    const far = JSON.parse(shrinkRgLine(head, '42', 9_000_000) as string).data.lines.text;
    expect(far).toBe('var "q"=1;xxxx… [the match is further along this line, at byte 9,000,000]');
    expect(shrinkRgLine('garbage', '1')).toBeUndefined();
  });
});

describe.each([...(hasRg ? ['rg'] : []), 'the fallback'])('grep on a match far along a long line, with %s', (by) => {
  afterEach(() => vi.unstubAllEnvs());

  const find = async (text: string, pattern: string) => {
    if (by !== 'rg') vi.stubEnv('PATH', '/nonexistent');
    const d = tempDir('far-match');
    writeFileSync(join(d, 'data.json'), text);
    const { output } = await grep(d, { pattern });
    return output.split('\n')[0].replace(/^data\.json:/, '');
  };

  it.each([1000, 400_000])('shows the text around it, %i characters in', async (before) => {
    const line = `${'é€😀 '.repeat(before / 5)}"port": 8080,${'y'.repeat(before)}`;
    const shown = await find(`{\n${line}\n}\n`, '"port"');
    expect(shown).toMatch(/^2:….*😀 "port": 8080,y+…$/);
    expect(shown.length).toBeLessThanOrEqual(302);
    expect(line).toContain(shown.slice(3, -1));
  });

  it('marks no cut where the line ends, and starts at the start for a match the start shows', async () => {
    expect(await find(`${'x'.repeat(1000)}port`, 'port')).toMatch(/^1:…x+port$/);
    expect(await find(`port${'x'.repeat(1000)}`, 'port')).toMatch(/^1:portx+$/);
    expect(await find('x'.repeat(1000), 'x+')).toBe(`1:${'x'.repeat(300)}`);
  });
});
