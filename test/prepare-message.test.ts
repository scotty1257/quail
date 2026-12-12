import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Rules } from '../src/settings';
import { attachmentChips, mentionCandidates, noVisionNotice, prepareMessage } from '../src/ui/mentions';

const noRules: Rules = { allow: [], deny: [], ask: [] };

describe('prepareMessage', () => {
  it('passes plain text through, showing what was typed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-prep-'));
    expect(prepareMessage('hello', undefined, dir, noRules)).toEqual({ text: 'hello' });
    expect(prepareMessage('hello [pasted]', 'hello [p]', dir, noRules)).toEqual({
      text: 'hello [pasted]',
      display: 'hello [p]',
    });
  });

  it('attaches a mentioned file and shows it as a chip', () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-prep-'));
    writeFileSync(join(dir, 'a.txt'), 'alpha');
    const r = prepareMessage('look at @a.txt', undefined, dir, noRules);
    expect(r.text).toContain('<file path="a.txt">\nalpha');
    expect(r.display).toBe('look at @a.txt  📄 a.txt');
    expect(r.images).toBeUndefined();
  });

  it('turns an image path into an attachment', () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-prep-'));
    writeFileSync(join(dir, 'shot.png'), 'png-bytes');
    const r = prepareMessage('what is in shot.png', 'typed', dir, noRules);
    expect(r.text).toBe('what is in [image: shot.png]');
    expect(r.images).toEqual([Buffer.from('png-bytes').toString('base64')]);
    expect(r.display).toBe('typed  📎 shot.png');
  });
});

describe('attachmentChips', () => {
  it('puts files before images, two spaces apart', () => {
    expect(attachmentChips(['a.ts', 'src/'], ['x.png'])).toBe('📄 a.ts  📄 src/  📎 x.png');
    expect(attachmentChips([], [])).toBe('');
  });
});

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
    expect(noVisionNotice('small')).toMatch(/small can't see images: switch with \/model/);
  });
});
