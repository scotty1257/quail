import { describe, expect, it } from 'vitest';
import { suggestRule } from '../src/settings';
import { traitsByName, UNKNOWN_TRAITS } from '../src/tools/traits';

// Only settings is loaded here, so no built-in tool has registered its traits: every name reads as unknown.
describe('suggestRule with the built-in tools not loaded', () => {
  it('offers no rule rather than a bare name that would allow every call', () => {
    expect(traitsByName('edit_file')).toBe(UNKNOWN_TRAITS);
    expect(suggestRule('edit_file', { path: 'src/a.ts' }, '/proj')).toBeUndefined();
    expect(suggestRule('write_file', { path: 'src/a.ts' }, '/proj')).toBeUndefined();
    expect(suggestRule('fetch_url', { url: 'https://docs.rs/a' }, '/proj')).toBeUndefined();
    expect(suggestRule('mystery', {}, '/proj')).toBeUndefined();
  });

  it('still scopes a command to the command, which needs no traits', () => {
    expect(suggestRule('run_command', { command: 'ls -la' }, '/proj')).toBe('run_command(ls -la)');
  });
});
