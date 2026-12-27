import { describe, expect, it } from 'vitest';
import { alertChannels, endAlert } from '../src/ui/chrome';
import { digitPrefix } from '../src/ui/components';

describe('picker rows', () => {
  it('show the digit that picks them, for the first nine and only while unfiltered', () => {
    expect(digitPrefix(0, '')).toBe('1. ');
    expect(digitPrefix(8, '')).toBe('9. ');
    expect(digitPrefix(9, '')).toBe('   ');
    expect(digitPrefix(0, 'abc')).toBe('');
  });
});

describe('the alert after a long turn', () => {
  it('has the answer, or why the message had none', () => {
    expect(endAlert(75, '/p/site', 'Both files are **done**.')).toEqual({
      subtitle: 'Done in 1m 15s · /p/site',
      body: 'Both files are done.',
    });
    expect(endAlert(75, '/p/site', '', 'A UserPromptSubmit hook blocked this message.')).toEqual({
      subtitle: 'Stopped after 1m 15s · /p/site',
      body: 'A UserPromptSubmit hook blocked this message.',
    });
  });
});

describe('ui.notifyStyle', () => {
  it('system posts a macOS notification on a Mac and falls back to the bell elsewhere', () => {
    expect(alertChannels('system', 'darwin')).toEqual({ bell: false, system: true });
    expect(alertChannels('system', 'linux')).toEqual({ bell: true, system: false });
    expect(alertChannels('both', 'linux')).toEqual({ bell: true, system: false });
    expect(alertChannels('bell', 'darwin')).toEqual({ bell: true, system: false });
  });
});
