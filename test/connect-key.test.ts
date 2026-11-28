import { describe, expect, it, vi } from 'vitest';
import { submitApiKey } from '../src/ui/connect';

describe('submitApiKey', () => {
  it('closes the box on an empty key without checking anything', async () => {
    const verify = vi.fn();
    expect(await submitApiKey('openrouter', '  ', { verify, save: vi.fn() })).toEqual({ kind: 'cancel' });
    expect(verify).not.toHaveBeenCalled();
  });

  it('saves a key the provider accepts, trimmed, and says where', async () => {
    const save = vi.fn();
    const r = await submitApiKey('openrouter', ' sk-1 ', {
      verify: async () => ({ ok: true, detail: 'key accepted' }),
      save,
    });
    expect(save).toHaveBeenCalledWith('openrouter', 'sk-1');
    expect(r.kind).toBe('saved');
    expect(r.kind === 'saved' && r.message).toMatch(
      /^Connected openrouter: key accepted\. Saved privately \(.+\)\. Pick a model with \/model\.$/,
    );
  });

  it('keeps the box open with the reason when the key is refused or cannot be saved', async () => {
    const save = vi.fn();
    expect(
      await submitApiKey('nvidia', 'bad', { verify: async () => ({ ok: false, detail: 'unauthorized' }), save }),
    ).toEqual({ kind: 'error', error: 'unauthorized — try again, or esc to cancel' });
    expect(save).not.toHaveBeenCalled();
    expect(
      await submitApiKey('nvidia', 'good', {
        verify: async () => ({ ok: true, detail: 'ok' }),
        save: () => {
          throw new Error('disk full');
        },
      }),
    ).toEqual({ kind: 'error', error: 'disk full — nothing saved; esc to cancel' });
  });
});
