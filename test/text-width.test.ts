import stringWidth from 'string-width';
import { describe, expect, it } from 'vitest';
import { duration, tildify } from '../src/ui/components';
import { expandTabs, graphemes, nextBoundary, prevBoundary, truncateEnd, truncateStart } from '../src/ui/graphemes';
import { bannerRows } from '../src/ui/quail';

describe('tildify', () => {
  const home = '/Users/scotty';
  it('replaces a real home-directory prefix', () => {
    expect(tildify('/Users/scotty', home)).toBe('~');
    expect(tildify('/Users/scotty/repos/quail', home)).toBe('~/repos/quail');
  });
  it('leaves a sibling that only shares the prefix alone', () => {
    expect(tildify('/Users/scottyx', home)).toBe('/Users/scottyx');
    expect(tildify('/Users/scottyx/a', home)).toBe('/Users/scottyx/a');
  });
  it('copes with a home that ends in a slash', () => {
    expect(tildify('/Users/scotty/a', '/Users/scotty/')).toBe('~/a');
  });
});

describe('duration at the boundaries', () => {
  it('never shows 60.0s, 60s or 60m', () => {
    expect(duration(59.9)).toBe('59.9s');
    expect(duration(59.96)).toBe('1m 00s');
    expect(duration(60)).toBe('1m 00s');
    expect(duration(119.6)).toBe('2m 00s');
    expect(duration(3599.9)).toBe('1h 00m');
    expect(duration(3600)).toBe('1h 00m');
  });
  it('shows zero for zero, negatives and nonsense', () => {
    expect(duration(0)).toBe('0.0s');
    expect(duration(-3)).toBe('0.0s');
    expect(duration(Number.NaN)).toBe('0.0s');
  });
});

describe('truncation by display width', () => {
  it('counts CJK and emoji as two columns', () => {
    const out = truncateEnd('中文字符测试', 7);
    expect(out).toBe('中文字…');
    expect(stringWidth(out)).toBeLessThanOrEqual(7);
    expect(stringWidth(truncateEnd('👍🏽👍🏽👍🏽👍🏽', 5))).toBeLessThanOrEqual(5);
  });
  it('counts combining marks as zero and never splits a grapheme', () => {
    expect(truncateEnd('éééé', 3)).toBe('éé…');
    expect(truncateEnd('👨‍👩‍👧 family', 4)).toBe('👨‍👩‍👧 …');
  });
  it('leaves text that fits alone and cuts paths at the start', () => {
    expect(truncateEnd('short', 10)).toBe('short');
    expect(truncateStart('/a/目录/file', 8)).toBe('…录/file');
  });
  it('keeps the banner inside the terminal with a wide model name', () => {
    for (const width of [24, 60]) {
      const rows = bannerRows({
        mode: 'code',
        model: '模型'.repeat(30),
        cwd: '~/目录'.repeat(20),
        version: '1',
        width,
      });
      for (const r of rows) expect(stringWidth(r)).toBeLessThanOrEqual(width);
    }
  });
  it('keeps combining accents in the banner', () => {
    const rows = bannerRows({ mode: 'code', model: 'm', cwd: '~/café', version: '1', width: 60 });
    expect(rows.join('\n')).toContain('é');
  });
});

describe('graphemes', () => {
  const family = '👨‍👩‍👧';
  const flag = '🇫🇷';
  const thumb = '👍🏽';
  it('splits by user-perceived character', () => {
    expect(graphemes(`a${family}${flag}${thumb}é`)).toEqual(['a', family, flag, thumb, 'é']);
  });
  it('steps over a whole cluster either way', () => {
    const s = `a${family}b`;
    expect(nextBoundary(s, 1)).toBe(1 + family.length);
    expect(prevBoundary(s, 1 + family.length)).toBe(1);
    expect(prevBoundary(s, 0)).toBe(0);
    expect(nextBoundary(s, s.length)).toBe(s.length);
  });
});

describe('expandTabs', () => {
  it('aligns to tab stops per line', () => {
    expect(expandTabs('a\tb')).toBe('a   b');
    expect(expandTabs('abcd\tb\n\tc')).toBe('abcd    b\n    c');
    expect(expandTabs('中\tx')).toBe('中  x');
  });
  it('leaves text without tabs untouched', () => {
    expect(expandTabs('plain')).toBe('plain');
  });
});
