import { describe, expect, it } from 'vitest';
import { expandPastes, pasteChip, routeInput } from '../src/interaction/input';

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
