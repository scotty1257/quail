import { describe, expect, it, vi } from 'vitest';
import { noVisionNotice } from '../src/attachments';
import { mentionCandidates } from '../src/ui/mentions';

describe('mentionCandidates', () => {
  it('lists the folder only once the input has an @', () => {
    const paths = vi.fn(() => ['a.ts']);
    expect(mentionCandidates('no mention', '/p', paths)).toEqual([]);
    expect(paths).not.toHaveBeenCalled();
    expect(mentionCandidates('see @a', '/p', paths)).toEqual(['a.ts']);
    expect(paths).toHaveBeenCalledWith('/p');
  });
  it('returns the same empty array every time, so the completer memo holds', () => {
    const paths = () => [];
    expect(mentionCandidates('x', '/p', paths)).toBe(mentionCandidates('y', '/p', paths));
  });
});

describe('noVisionNotice', () => {
  it("tells a local model's user to add its projector, and anyone else to switch models", () => {
    expect(noVisionNotice('local/ornith-35b-gguf')).toMatch(
      /local\/ornith-35b-gguf can't see images: put its vision projector \(mmproj-….gguf\) in the model's folder.*restart llama-server/,
    );
    const loadedWithout = noVisionNotice('local/ornith-35b-gguf', true);
    expect(loadedWithout).toMatch(
      /has a vision projector, but llama-server started before it was added: restart llama-server/,
    );
    expect(loadedWithout).not.toContain('put its vision projector');
    expect(noVisionNotice('small')).toMatch(/small can't see images: switch with \/model/);
  });
});
