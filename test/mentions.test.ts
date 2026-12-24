import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { expandMentions, extractImages, namedPaths, readImageMentions } from '../src/attachments';
import type { Rules } from '../src/settings';

const noRules: Rules = { allow: [], deny: [], ask: [] };
/** What tells quail a file is a PNG: its first bytes. */
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');

const isRoot = process.getuid?.() === 0;
const hasMkfifo = (() => {
  try {
    execFileSync('which', ['mkfifo'], { stdio: 'ignore' });
    return process.platform !== 'win32';
  } catch {
    return false;
  }
})();

describe('expandMentions skips what it cannot read', () => {
  let writer: ChildProcess | undefined;
  afterEach(() => {
    writer?.kill('SIGKILL');
    writer = undefined;
  });

  it.skipIf(isRoot)('skips an unreadable file with a note instead of throwing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-mention-'));
    writeFileSync(join(dir, 'secret.txt'), 'hidden');
    chmodSync(join(dir, 'secret.txt'), 0o000);
    const r = expandMentions('look at @secret.txt please', dir, noRules);
    expect(r.files).toEqual([]);
    expect(r.text).toContain('secret.txt');
    expect(r.text).toMatch(/couldn't read/i);
    expect(r.text).not.toContain('hidden');
  });

  it.skipIf(!hasMkfifo)('does not read from a named pipe', () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-mention-'));
    const fifo = join(dir, 'pipe');
    execFileSync('mkfifo', [fifo]);
    // A writer that would hand the pipe's contents to a reader, so the old code returns instead of blocking.
    writer = spawn('sh', ['-c', `printf piped > "${fifo}"`], { stdio: 'ignore' });
    const r = expandMentions('@pipe', dir, noRules);
    expect(r.files).toEqual([]);
    expect(r.text).not.toContain('piped');
    expect(r.text).toMatch(/not a regular file/i);
  });

  it.skipIf(process.platform === 'win32')('does not read a device such as /dev/zero', () => {
    const r = expandMentions('@/dev/zero', tmpdir(), noRules);
    expect(r.files).toEqual([]);
    expect(r.text).toMatch(/not a regular file/i);
  });

  it('still attaches regular files and directories', () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-mention-'));
    writeFileSync(join(dir, 'a.txt'), 'alpha');
    const r = expandMentions('@a.txt and @.', dir, noRules);
    expect(r.files).toEqual(['a.txt', '.']);
    expect(r.text).toContain('alpha');
  });
});

describe('expandMentions follows read rules', () => {
  const rules = (r: Partial<Rules>): Rules => ({ ...noRules, ...r });
  const project = () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'quail-mention-')));
    mkdirSync(join(dir, 'secrets'));
    writeFileSync(join(dir, 'secrets', 'key.txt'), 'sk-live-123');
    writeFileSync(join(dir, 'secrets', 'readme.md'), 'how keys are rotated');
    writeFileSync(join(dir, 'notes.txt'), 'plain notes');
    return dir;
  };
  const denied = (rel: string) => `<skipped path="${rel}">a deny rule in your permissions covers it</skipped>`;

  it('skips a file a deny rule covers, with a note that says why', () => {
    const r = expandMentions('look at @secrets/key.txt', project(), rules({ deny: ['read_file(secrets/**)'] }));
    expect(r.files).toEqual([]);
    expect(r.text).not.toContain('sk-live-123');
    expect(r.text).toContain(denied('secrets/key.txt'));
  });

  it('skips a folder a deny rule covers entirely', () => {
    const r = expandMentions('@secrets', project(), rules({ deny: ['read_file(secrets/**)'] }));
    expect(r.files).toEqual([]);
    expect(r.text).not.toContain('key.txt');
    expect(r.text).toContain(denied('secrets'));
  });

  it('counts an ask rule as approved, since the user named the file', () => {
    const r = expandMentions('@secrets/key.txt', project(), rules({ ask: ['read_file(secrets/**)'] }));
    expect(r.files).toEqual(['secrets/key.txt']);
    expect(r.text).toContain('sk-live-123');
  });

  it('leaves files a deny rule covers out of a directory listing', () => {
    const deny = ['read_file(secrets/key.txt)', 'read_file(notes.txt)'];
    const r = expandMentions('@secrets and @.', project(), rules({ deny }));
    expect(r.files).toEqual(['secrets', '.']);
    expect(r.text).toContain('readme.md');
    expect(r.text).not.toContain('key.txt');
    expect(r.text).not.toMatch(/^notes\.txt$/m);
  });

  it('keeps files an ask rule covers in a directory listing', () => {
    const r = expandMentions('@secrets', project(), rules({ ask: ['read_file(secrets/**)'] }));
    expect(r.text).toContain('key.txt');
  });
});

describe('expandMentions with a location or a big file', () => {
  const folder = () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-mention-'));
    writeFileSync(join(dir, 'notes.md'), 'line one\nline two\n');
    return dir;
  };

  it('attaches the file for a mention with a line number', () => {
    const dir = folder();
    const r = expandMentions('look at @notes.md:2', dir, noRules);
    expect(r.files).toEqual(['notes.md']);
    expect(r.text).toContain('line two');
  });

  it('attaches the file for a mention with a line range or a line and column', () => {
    const dir = folder();
    for (const mention of ['@notes.md:2-5', '@notes.md:2:7']) {
      const r = expandMentions(`look at ${mention}`, dir, noRules);
      expect(r.files).toEqual(['notes.md']);
      expect(r.text).toContain('line two');
    }
  });

  it('skips an @word that is not a file, without a note', () => {
    const r = expandMentions('@bob please', folder(), noRules);
    expect(r.files).toEqual([]);
    expect(r.text).not.toContain('<skipped');
  });

  it('says a path-like mention that is not in the project was not found', () => {
    const dir = folder();
    const r = expandMentions('look @nope.ts', dir, noRules);
    expect(r.files).toEqual([]);
    expect(r.text).toContain('<skipped path="nope.ts">not found in the project</skipped>');
  });

  it('does not note an @word that is not found and has no dot or slash', () => {
    const r = expandMentions('ask @alice about it', folder(), noRules);
    expect(r.text).not.toContain('<skipped');
    expect(r.text).toBe('ask @alice about it');
  });

  it('still attaches a found file next to a missing one', () => {
    const dir = folder();
    const r = expandMentions('compare @notes.md with @nope.ts', dir, noRules);
    expect(r.files).toEqual(['notes.md']);
    expect(r.text).toContain('line two');
    expect(r.text).toContain('<skipped path="nope.ts">not found in the project</skipped>');
  });

  it('says why a file over 2 MB was skipped', () => {
    const dir = folder();
    writeFileSync(join(dir, 'big.txt'), 'a'.repeat(2_000_001));
    const r = expandMentions('@big.txt', dir, noRules);
    expect(r.files).toEqual([]);
    expect(r.text).toContain('big.txt');
    expect(r.text).toContain('2 MB');
  });
});

describe('expandMentions says why it left a mention out', () => {
  it('notes each file after the 60,000-character budget is used up', () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-mention-'));
    for (const n of ['a.txt', 'b.txt', 'c.txt', 'd.txt']) writeFileSync(join(dir, n), 'x'.repeat(40_000));
    const { blocks, files } = expandMentions('compare @a.txt @b.txt @c.txt @d.txt', dir, noRules);
    expect(files).toEqual(['a.txt', 'b.txt']);
    expect(blocks.filter((b) => b.startsWith('<skipped'))).toEqual([
      expect.stringContaining('path="c.txt"'),
      expect.stringContaining('path="d.txt"'),
    ]);
    expect(blocks[2]).toContain('60,000');
  });

  it('notes a binary file, and still attaches the text files around it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-mention-'));
    writeFileSync(join(dir, 'report.pdf'), Buffer.from('%PDF-1.4\u0000\u0001binary'));
    writeFileSync(join(dir, 'a.txt'), 'hello');
    const { text, files } = expandMentions('summarise @report.pdf and @a.txt', dir, noRules);
    expect(files).toEqual(['a.txt']);
    expect(text).toContain('<skipped path="report.pdf">it is a binary file');
    expect(text).toContain('<file path="a.txt">');
  });
});

describe('a path ends only at ASCII whitespace', () => {
  const shot = 'Screenshot 2026-12-14 at 10.00.00 AM.png';

  it('attaches a dragged-in macOS screenshot, whose name holds U+202F', () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-mention-'));
    writeFileSync(join(dir, shot), PNG);
    const typed = `look at ${join(dir, shot).replace(/ /g, '\\ ')} please`;
    expect(extractImages(typed, dir, noRules).names).toEqual([shot]);
  });

  it('attaches an @image and an @file with U+202F, U+00A0 or U+3000 in the name', () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-mention-'));
    const note = 'a b　c.md';
    writeFileSync(join(dir, shot), PNG);
    writeFileSync(join(dir, note), 'the note');
    const at = (name: string) => `@${name.replace(/ /g, '\\ ')}`;
    expect(readImageMentions(`see ${at(shot)} now`, dir, noRules).names).toEqual([shot]);
    expect(expandMentions(`read ${at(note)} now`, dir, noRules).files).toEqual([note]);
    expect(namedPaths(`see ${at(shot)} now`)).toContain(shot);
  });

  it('still ends a path at a tab or a newline', () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-mention-'));
    writeFileSync(join(dir, 'a.md'), 'x');
    writeFileSync(join(dir, 'b.md'), 'y');
    expect(expandMentions('@a.md\t@b.md\n@a.md', dir, noRules).files).toEqual(['a.md', 'b.md']);
  });
});
