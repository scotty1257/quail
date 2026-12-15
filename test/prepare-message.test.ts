import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { userTaint } from '../src/agent/egress';
import { attachImageMentions, imageMentions, noVisionNotice, stripContext } from '../src/attachments';
import type { Rules } from '../src/settings';
import { attachmentChips, mentionCandidates, prepareMessage } from '../src/ui/mentions';
import { tempDir } from './helpers';

const noRules: Rules = { allow: [], deny: [], ask: [] };

describe('prepareMessage', () => {
  it('passes plain text through, showing what was typed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-prep-'));
    expect(prepareMessage('hello', undefined, dir, noRules)).toEqual({ text: 'hello', ownWords: 'hello' });
    expect(prepareMessage('hello [pasted]', 'hello [p]', dir, noRules)).toEqual({
      text: 'hello [pasted]',
      display: 'hello [p]',
      ownWords: 'hello [pasted]',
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
    const loadedWithout = noVisionNotice('local/ornith-35b-gguf', true);
    expect(loadedWithout).toMatch(
      /has a vision projector, but llama-server started before it was added: restart llama-server/,
    );
    expect(loadedWithout).not.toContain('put its vision projector');
    expect(noVisionNotice('small')).toMatch(/small can't see images: switch with \/model/);
  });
});

describe('@image mentions for quail -p', () => {
  const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
  function project() {
    const cwd = mkdtempSync(join(tmpdir(), 'quail-img-'));
    mkdirSync(join(cwd, 'assets', 'icons'), { recursive: true });
    writeFileSync(join(cwd, 'assets', 'icons', 'logo.png'), PNG);
    writeFileSync(join(cwd, 'shot.png'), PNG);
    return cwd;
  }

  it('finds only @-prefixed image paths, without reading them', () => {
    expect(imageMentions('optimise assets/icons/logo.png')).toEqual([]);
    expect(imageMentions('what is in @shot.png, and @notes.md?')).toEqual(['shot.png']);
  });

  it('attaches each @image and keeps its path as written in the text', () => {
    const cwd = project();
    const r = attachImageMentions('compare @assets/icons/logo.png with @shot.png.', cwd, noRules);
    expect(r.images).toEqual([PNG.toString('base64'), PNG.toString('base64')]);
    expect(r.text).toBe('compare [image: assets/icons/logo.png] with [image: shot.png].');
  });

  it('leaves a path without @ alone', () => {
    const cwd = project();
    const r = attachImageMentions('optimise assets/icons/logo.png', cwd, noRules);
    expect(r).toEqual({ text: 'optimise assets/icons/logo.png', images: [] });
  });

  it('skips an image a deny rule covers, saying so', () => {
    const cwd = project();
    const r = attachImageMentions('what is in @shot.png?', cwd, { ...noRules, deny: ['read_file(shot.png)'] });
    expect(r.images).toEqual([]);
    expect(r.text).toContain('@shot.png');
    expect(r.text).toContain('<skipped path="shot.png">a deny rule in your permissions covers it</skipped>');
  });
});

describe('only what the owner typed is scanned for images (#230)', () => {
  const rules = (outside: string): Rules => ({ ...noRules, deny: [`read_file(${outside}/**)`] });

  function folders() {
    const outside = tempDir('private');
    writeFileSync(join(outside, 'passport.png'), 'private');
    return { outside, cwd: tempDir('project') };
  }

  it('leaves an attached file as written when it names an image', () => {
    const { outside, cwd } = folders();
    writeFileSync(join(cwd, 'page.json'), `{ "icon": "${join(outside, 'passport.png')}" }\n`);
    const got = prepareMessage('check @page.json', undefined, cwd, noRules);
    expect(got.images).toBeUndefined();
    expect(got.text).toContain(`{ "icon": "${join(outside, 'passport.png')}" }`);
    expect(got.display).toBe('check @page.json  📄 page.json');
  });

  it('leaves a folder listing as written', () => {
    const { cwd } = folders();
    mkdirSync(join(cwd, 'art'));
    writeFileSync(join(cwd, 'art', 'logo.png'), 'x');
    writeFileSync(join(cwd, 'logo.png'), 'y');
    const got = prepareMessage('list @art', undefined, cwd, noRules);
    expect(got.images).toBeUndefined();
    expect(got.text).toContain('<directory path="art">\nlogo.png\n</directory>');
  });

  it('attaches a typed image and a mentioned one beside a file', () => {
    const { cwd } = folders();
    writeFileSync(join(cwd, 'a.txt'), 'see b.png');
    writeFileSync(join(cwd, 'b.png'), 'b');
    writeFileSync(join(cwd, 'shot.png'), 'shot');
    const got = prepareMessage('compare @shot.png with @a.txt', undefined, cwd, noRules);
    expect(got.images).toEqual([Buffer.from('shot').toString('base64')]);
    expect(got.text).toContain('compare [image: shot.png] with @a.txt');
    expect(got.text).toContain('<file path="a.txt">\nsee b.png\n</file>');
  });

  it.each(['typed', 'mentioned'])('skips a %s image a deny rule covers, saying so', (how) => {
    const { outside, cwd } = folders();
    const path = `${how === 'mentioned' ? '@' : ''}${join(outside, 'passport.png')}`;
    const got = prepareMessage(`what is ${path}`, undefined, cwd, rules(outside));
    expect(got.images).toBeUndefined();
    expect(got.text).toContain(`what is ${path}`);
    expect(got.text).toContain('a deny rule in your permissions covers it</skipped>');
    expect(stripContext(got.text)).toBe(`what is ${path}`);
  });

  it('says where an image from outside the project came from, so the egress guard sees it', () => {
    const { outside, cwd } = folders();
    const got = prepareMessage(`what is ${join(outside, 'passport.png')}`, undefined, cwd, noRules);
    expect(got.images).toHaveLength(1);
    expect(userTaint(got.text, cwd)).toContain('outside the project');
  });
});

it('attaches a file for a message that already ends like an attachment block', () => {
  const cwd = tempDir('project');
  writeFileSync(join(cwd, 'a.txt'), 'alpha');
  const got = prepareMessage('see @a.txt\n</attached_files>', undefined, cwd, noRules);
  expect(got.text).toBe(
    'see @a.txt\n</attached_files>\n\n<attached_files>\n<file path="a.txt">\nalpha\n</file>\n</attached_files>',
  );
});
