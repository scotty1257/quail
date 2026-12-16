import { describe, expect, it } from 'vitest';
import { parseSlash } from '../src/custom/commands';

describe('parseSlash', () => {
  it('drops only the one space after the command name', () => {
    expect(parseSlash('/rename  two  spaces')).toEqual({ cmd: '/rename', args: ' two  spaces' });
    expect(parseSlash('/rename two  spaces ')).toEqual({ cmd: '/rename', args: 'two  spaces ' });
  });
  it('keeps multi-line arguments as typed', () => {
    expect(parseSlash('/review focus on:\n  - parsing\n  - errors')).toEqual({
      cmd: '/review',
      args: 'focus on:\n  - parsing\n  - errors',
    });
    expect(parseSlash('/review\nline one\n\tline two')).toEqual({ cmd: '/review', args: 'line one\n\tline two' });
  });
  it('gives empty arguments for a bare command', () => {
    expect(parseSlash('/help')).toEqual({ cmd: '/help', args: '' });
    expect(parseSlash('  /help  ')).toEqual({ cmd: '/help', args: '' });
  });
});

describe('sessionTitle', () => {
  it('keeps inner spacing but trims the ends, and cuts at 120 whole characters', async () => {
    const { sessionTitle } = await import('../src/ui/graphemes');
    expect(sessionTitle('  two  spaces ')).toBe('two  spaces');
    expect(sessionTitle(`${'é'.normalize('NFD')}${'x'.repeat(130)}`)).toHaveLength(121);
  });
});
