import { describe, expect, it } from 'vitest';
import { editRefusal, expandPastes, pasteChip, routeInput, runsImage } from '../src/interaction/input';

describe('routeInput', () => {
  it.each([
    ['', { kind: 'empty' }],
    ['   ', { kind: 'empty' }],
    ['!ls -la', { kind: 'shell', cmd: 'ls -la' }],
    ['!  git status ', { kind: 'shell', cmd: 'git status' }],
    ['/model qwen', { kind: 'slash' }],
    ['/help', { kind: 'slash' }],
    ['/', { kind: 'slash' }],
    ['  /plan show', { kind: 'slash' }],
    ['// comment', { kind: 'message' }],
    ['//', { kind: 'message' }],
    ['/usr/bin/env node', { kind: 'message' }],
    ['/tmp/x is broken', { kind: 'message' }],
    ['hello /model', { kind: 'message' }],
    ['@src/a.ts explain', { kind: 'message' }],
    ['what is 2+2', { kind: 'message' }],
  ])('routes %j', (input, route) => {
    expect(routeInput(input)).toEqual(route);
  });
});

it('knows /image from a line that only looks like it', () => {
  for (const line of ['/image', '  /image an owl', '/image\nan owl']) expect(runsImage(line), line).toBe(true);
  for (const line of ['/images', '/image/a.png', 'say /image', '//image an owl', '/imagine'])
    expect(runsImage(line), line).toBe(false);
});

describe('editRefusal', () => {
  it.each(['write the file instead', '/usr/bin/env node', '// a comment', 'look at @notes.md'])(
    'lets %j replace a message',
    (text) => expect(editRefusal(text)).toBeUndefined(),
  );

  it.each(['/model qwen', '  /help', '!ls', ''])('refuses %j with a sentence that says what to do', (text) => {
    expect(editRefusal(text)).toBe(
      'An edited message is sent to the model as text, so it can’t start with / or !. Change it, or press esc to leave the message as it was.',
    );
  });
});

describe('pasteChip', () => {
  const lines = (n: number) => Array.from({ length: n }, () => 'x').join('\n');

  it('keeps a paste inline below both limits', () => {
    expect(pasteChip(lines(7), 1)).toBeUndefined();
    expect(pasteChip('y'.repeat(799), 1)).toBeUndefined();
  });
  it('turns a paste with 8 lines into a chip', () => {
    expect(pasteChip(lines(8), 1)).toBe('[pasted #1 · 8 lines]');
  });
  it('turns a single line of 800 characters into a chip', () => {
    expect(pasteChip('y'.repeat(800), 2)).toBe('[pasted #2 · 1 line]');
  });
  it('counts a 400-line block', () => {
    expect(pasteChip(lines(400), 3)).toBe('[pasted #3 · 400 lines]');
  });
});

describe('expandPastes', () => {
  it('puts the pasted text back where its chip is', () => {
    expect(expandPastes('a [pasted #1 · 8 lines] b', new Map([[1, 'X']]))).toBe('a X b');
  });
  it('leaves a chip with an unknown id as it is', () => {
    expect(expandPastes('a [pasted #4 · 8 lines] b', new Map([[1, 'X']]))).toBe('a [pasted #4 · 8 lines] b');
  });
});
