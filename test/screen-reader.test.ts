import { renderToString } from 'ink';
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Banner, BusyLine, ThinkingLive, ToolLine } from '../src/ui/components';

const BRAILLE = /[⠀-⣿]/;
const BLOCKS = /[▀▄█▌▐▖▗▘▙▚▛▜▝▞▟]/;
const render = (el: ReturnType<typeof createElement>) => renderToString(el, { columns: 100 });
const banner = () =>
  render(
    createElement(Banner, { mode: 'code', model: 'local/ornith-35b', cwd: '/tmp/p', version: '0.4.0', width: 100 }),
  );

afterEach(() => vi.unstubAllEnvs());

describe('with INK_SCREEN_READER=true', () => {
  it('the banner is plain text, with no block art or egg', () => {
    vi.stubEnv('INK_SCREEN_READER', 'true');
    const out = banner();
    expect(out).not.toMatch(BLOCKS);
    expect(out).toContain('quail v0.4.0');
    expect(out).toContain('local/ornith-35b');
  });

  it('busy, thinking and running-tool lines carry no spinner or twinkle glyphs', () => {
    vi.stubEnv('INK_SCREEN_READER', 'true');
    const lines = [
      render(createElement(BusyLine, { frame: 3, label: 'Working', detail: '' })),
      render(createElement(ThinkingLive, { frame: 3, tail: 'hmm' })),
      render(
        createElement(ToolLine, { name: 'run_command', label: 'npm test', risk: 'exec', running: true, frame: 3 }),
      ),
    ].join('\n');
    expect(lines).not.toMatch(BRAILLE);
    expect(lines).not.toMatch(/[✢✳✶✻✽]/);
    expect(lines).toContain('Working');
  });
});

describe('without it', () => {
  it('the banner keeps its art', () => {
    vi.stubEnv('INK_SCREEN_READER', '');
    expect(banner()).toMatch(BLOCKS);
  });
});
