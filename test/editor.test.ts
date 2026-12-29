import { describe, expect, it } from 'vitest';
import { editInEditor, editorCommand } from '../src/util/editor';

describe('editor', () => {
  it('prefers VISUAL, then EDITOR, then vi', () => {
    expect(editorCommand({ VISUAL: 'code --wait', EDITOR: 'nvim' })).toBe('code --wait');
    expect(editorCommand({ EDITOR: 'nvim' })).toBe('nvim');
    expect(editorCommand({})).toMatch(/^"\/.*\/vi"$/);
  });
  it('round-trips through an editor command', () => {
    // A stand-in "editor" that appends a line to the file it is given.
    const env = { ...process.env, VISUAL: `sh -c 'printf "%s\\n" "$(cat "$0") and more" > "$0"'` };
    expect(editInEditor('draft', env)).toBe('draft and more');
  });
  it('returns undefined when the editor fails', () => {
    expect(editInEditor('x', { ...process.env, VISUAL: 'false' })).toBeUndefined();
  });
});
