import { describe, expect, it } from 'vitest';
import { fileLink, setLinks, terminalSupportsLinks } from '../src/ui/links';

describe('file links', () => {
  it('knows which terminals open them', () => {
    expect(terminalSupportsLinks({ TERM_PROGRAM: 'iTerm.app' })).toBe(true);
    expect(terminalSupportsLinks({ TERM: 'xterm-kitty' })).toBe(true);
    expect(terminalSupportsLinks({ TERM_PROGRAM: 'Apple_Terminal', TERM: 'xterm-256color' })).toBe(false);
  });
  it('wraps paths in OSC 8 only when on', () => {
    setLinks('off');
    expect(fileLink('src/a.ts', 'src/a.ts', '/p')).toBe('src/a.ts');
    setLinks('on');
    expect(fileLink('src/a b.ts', 'src/a b.ts', '/p')).toBe('\x1b]8;;file:///p/src/a%20b.ts\x07src/a b.ts\x1b]8;;\x07');
    setLinks('auto', {});
    expect(fileLink('x', 'x')).toBe('x');
  });
});
