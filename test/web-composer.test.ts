import { describe, expect, it } from 'vitest';
import { type ComposerState, commandMatches, composerKey, holdFocus, mentionAt } from '../web/src/composer';

const state = (o: Partial<ComposerState> = {}): ComposerState => ({ text: 'hello', busy: false, menu: 'none', ...o });
const key = (k: string, o: { shiftKey?: boolean; composing?: boolean } = {}) => ({
  key: k,
  shiftKey: o.shiftKey ?? false,
  composing: o.composing ?? false,
});

describe('composerKey', () => {
  it('enter sends, shift+enter adds a line, enter while composing does nothing', () => {
    expect(composerKey(key('Enter'), state())).toEqual({ type: 'send' });
    expect(composerKey(key('Enter', { shiftKey: true }), state())).toEqual({ type: 'newline' });
    expect(composerKey(key('Enter', { composing: true }), state())).toEqual({ type: 'none' });
    expect(composerKey(key('Enter'), state({ text: '   ' }))).toEqual({ type: 'none' });
  });

  it('a slash opens the command list', () => {
    expect(composerKey(key('/'), state({ text: '' }))).toEqual({ type: 'openCommands' });
    expect(composerKey(key('/'), state({ text: 'a/b' }))).toEqual({ type: 'none' });
    expect(composerKey(key('Enter'), state({ text: '/he', menu: 'commands' }))).toEqual({ type: 'pick' });
    expect(composerKey(key('Escape'), state({ menu: 'commands' }))).toEqual({ type: 'closeMenu' });
  });

  it('sending while busy queues, and up brings the last queued message back', () => {
    expect(composerKey(key('Enter'), state({ busy: true }))).toEqual({ type: 'queue' });
    expect(composerKey(key('ArrowUp'), state({ busy: true, text: '' }))).toEqual({ type: 'recall' });
    expect(composerKey(key('ArrowUp'), state({ busy: true }))).toEqual({ type: 'none' });
  });
});

describe('the menus', () => {
  it('matches commands by prefix, aliases included', () => {
    const list = [
      { name: '/model', aliases: ['/m'], help: 'Pick a model' },
      { name: '/memory', aliases: [], help: 'What quail remembers' },
      { name: '/help', aliases: [], help: 'Commands' },
    ];
    expect(commandMatches(list, '/me').map((c) => c.name)).toEqual(['/memory']);
    expect(commandMatches(list, '/m').map((c) => c.name)).toEqual(['/model', '/memory']);
    expect(commandMatches(list, 'hello')).toEqual([]);
  });

  it('finds the @ mention the caret is in', () => {
    expect(mentionAt('look at @src/ma', 15)).toEqual({ start: 8, prefix: 'src/ma' });
    expect(mentionAt('mail me@example.com', 19)).toBeUndefined();
    expect(mentionAt('@', 1)).toEqual({ start: 0, prefix: '' });
  });
});

describe('a menu row press', () => {
  it('is kept from taking focus off the message box', () => {
    let prevented = false;
    holdFocus({ preventDefault: () => (prevented = true) });
    expect(prevented).toBe(true);
  });
});
