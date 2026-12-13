import { describe, expect, it } from 'vitest';
import { fileLink, setLinks, terminalSupportsLinks, webLink } from '../src/links';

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

describe('web links', () => {
  const url = 'https://maps.apple.com/?ll=45.52310,-122.67650&q=Case%20Study%20Coffee';
  it('wraps the words in OSC 8 when links are on', () => {
    setLinks('on');
    expect(webLink(url, 'Open in Maps')).toBe(`\x1b]8;;${url}\x07Open in Maps\x1b]8;;\x07`);
  });
  it('writes the address out after the words when links are off, so it can still be opened', () => {
    setLinks('off');
    expect(webLink(url, 'Open in Maps')).toBe(`Open in Maps ${url}`);
    setLinks('auto', { TERM_PROGRAM: 'Apple_Terminal' });
    expect(webLink(url, 'Open in Maps')).toBe(`Open in Maps ${url}`);
  });
  it('never puts an address that could end the escape into one: only http and https, with no control characters', () => {
    setLinks('on');
    expect(webLink('javascript:alert(1)', 'x')).toBe('x');
    expect(webLink('https://a.example/\x07\x1b]8;;https://evil.example', 'x')).toBe('x');
    expect(webLink('not an address', 'x')).toBe('x');
    setLinks('off');
    expect(webLink('file:///etc/passwd', 'x')).toBe('x');
  });
});
