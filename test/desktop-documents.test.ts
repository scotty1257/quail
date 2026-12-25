import { execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  asSaveRequest,
  DocumentGrants,
  documentPagePath,
  isMarkdownFile,
  MAX_DOCUMENT_BYTES,
  readDocument,
  removeListAdvice,
  saveDocument,
} from '../electron/documents';
import { menuTemplate } from '../electron/menu';
import { commandAction } from '../web/src/desktop';
import { documentTitle, documentView, splitMode } from '../web/src/document';
import { parseRoute, routePath } from '../web/src/router';

let dir: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'quail-docs-')));
});

describe('isMarkdownFile', () => {
  it('takes the Markdown extensions, in any case, and only absolute paths', () => {
    for (const p of ['/a/b.md', '/a/B.MD', '/a/b.markdown', '/a/b.mdown', '/a/b.mkd'])
      expect(isMarkdownFile(p)).toBe(true);
    for (const p of ['/a/b.txt', '/a/md', '/a/b.md.exe', 'b.md', '', '/a/.md/x']) expect(isMarkdownFile(p)).toBe(false);
  });
});

describe('the document route', () => {
  it('round-trips an absolute path through /doc?path=', () => {
    const path = '/Users/me/notes/a b#c.md';
    const address = routePath({ page: 'document', path });
    expect(address.startsWith('/doc?path=')).toBe(true);
    expect(parseRoute(address)).toEqual({ page: 'document', path });
    expect(documentPagePath(path)).toBe(address);
  });

  it('is notFound without an absolute path', () => {
    expect(parseRoute('/doc')).toEqual({ page: 'notFound' });
    expect(parseRoute('/doc?path=notes.md')).toEqual({ page: 'notFound' });
  });
});

describe('DocumentGrants', () => {
  it('lets a window read only the documents the app opened in it, until it closes', () => {
    const grants = new DocumentGrants();
    grants.grant(1, '/a/x.md');
    expect(grants.allows(1, '/a/x.md')).toBe(true);
    expect(grants.allows(2, '/a/x.md')).toBe(false);
    expect(grants.allows(1, '/a/y.md')).toBe(false);
    expect(grants.windowShowing('/a/x.md')).toBe(1);
    grants.closed(1);
    expect(grants.allows(1, '/a/x.md')).toBe(false);
    expect(grants.windowShowing('/a/x.md')).toBeUndefined();
  });

  it('finds the window showing a file by any path that leads to it', () => {
    const real = join(dir, 'real.md');
    const link = join(dir, 'link.md');
    writeFileSync(real, 'a');
    writeFileSync(join(dir, 'other.md'), 'a');
    symlinkSync(real, link);
    const grants = new DocumentGrants();
    grants.grant(1, link);
    expect(grants.windowShowing(real)).toBe(1);
    expect(grants.windowShowing(link)).toBe(1);
    expect(grants.windowShowing(join(dir, 'other.md'))).toBeUndefined();
    // It may still read and save only by the path it was opened on.
    expect(grants.allows(1, real)).toBe(false);
  });

  it('gives each name of a hard-linked file its own window, and another letter case the same one', () => {
    const one = join(dir, 'One.md');
    const two = join(dir, 'two.md');
    writeFileSync(one, 'a');
    linkSync(one, two);
    const grants = new DocumentGrants();
    grants.grant(1, one);
    // A save replaces the file under its own name, so the other name keeps the old text.
    expect(grants.windowShowing(two)).toBeUndefined();
    const otherCase = join(dir, 'ONE.md');
    if (existsSync(otherCase)) expect(grants.windowShowing(otherCase)).toBe(1);
  });

  it('never grants a path that is not a Markdown file', () => {
    const grants = new DocumentGrants();
    grants.grant(1, '/etc/passwd');
    expect(grants.allows(1, '/etc/passwd')).toBe(false);
  });
});

describe('readDocument and saveDocument', () => {
  it('reads the text and its modification time', () => {
    const file = join(dir, 'a.md');
    writeFileSync(file, '# Hi\n');
    const read = readDocument(file);
    expect(read).toEqual({ ok: true, text: '# Hi\n', mtimeMs: statSync(file).mtimeMs });
  });

  it('refuses a file that is not UTF-8 instead of turning its accents into U+FFFD, and leaves it untouched', () => {
    const file = join(dir, 'old.md');
    const original = Buffer.from('café, déjà vu\n', 'latin1');
    writeFileSync(file, original);
    expect(readDocument(file)).toMatchObject({ ok: false, error: expect.stringContaining('not UTF-8') });
    writeFileSync(file, Buffer.from('\ufffea\u0000b', 'utf16le'));
    expect(readDocument(file)).toMatchObject({ ok: false });
    expect(readFileSync(file)).toEqual(Buffer.from('\ufffea\u0000b', 'utf16le'));
  });

  it('opens UTF-8 with and without a BOM and saves it back byte for byte', () => {
    for (const bytes of [
      Buffer.from('café ✓\n'),
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('café\n')]),
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('café\r\n')]),
    ]) {
      const file = join(dir, 'u.md');
      writeFileSync(file, bytes);
      const read = readDocument(file);
      if (!read.ok) throw new Error(read.error);
      expect(saveDocument(file, read.text, read.mtimeMs).ok).toBe(true);
      expect(readFileSync(file)).toEqual(bytes);
    }
  });

  it('shows a file that starts with a BOM without it, so its first heading is a heading', () => {
    const file = join(dir, 'bom.md');
    writeFileSync(file, '\ufeff# Links\n');
    expect(readDocument(file)).toMatchObject({ text: '# Links\n' });
    expect(saveDocument(file, '# Links!\n', undefined).ok).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe('\ufeff# Links!\n');
  });

  it('says plainly when the file is missing, a folder or too big', () => {
    expect(readDocument(join(dir, 'gone.md'))).toMatchObject({ ok: false, error: expect.stringContaining('gone.md') });
    writeFileSync(join(dir, 'big.md'), 'x'.repeat(MAX_DOCUMENT_BYTES + 1));
    expect(readDocument(join(dir, 'big.md'))).toMatchObject({ ok: false, error: expect.stringContaining('too big') });
  });

  it('saves, keeping the file mode, and returns the new modification time', () => {
    const file = join(dir, 'a.md');
    writeFileSync(file, 'old');
    chmodSync(file, 0o640);
    const { mtimeMs } = readDocument(file) as { mtimeMs: number };
    const saved = saveDocument(file, 'new', mtimeMs);
    expect(saved).toEqual({ ok: true, mtimeMs: statSync(file).mtimeMs });
    expect(readFileSync(file, 'utf8')).toBe('new');
    expect(statSync(file).mode & 0o777).toBe(0o640);
  });

  it('refuses to overwrite a file changed on disk since it was read, and allows only the version it named', () => {
    const file = join(dir, 'a.md');
    const theirs = (text: string, at: number) => {
      writeFileSync(file, text);
      utimesSync(file, new Date(at), new Date(at));
    };
    writeFileSync(file, 'one');
    const { mtimeMs } = readDocument(file) as { mtimeMs: number };
    theirs('two', 5_000);
    expect(saveDocument(file, 'mine', mtimeMs)).toEqual({
      ok: false,
      ask: { kind: 'changed', mtimeMs: 5_000 },
      error: expect.any(String),
    });
    expect(readFileSync(file, 'utf8')).toBe('two');
    // Changed again while the owner was reading the question: that version was never asked about.
    theirs('three', 9_000);
    expect(saveDocument(file, 'mine', 5_000)).toMatchObject({ ok: false, ask: { kind: 'changed', mtimeMs: 9_000 } });
    expect(readFileSync(file, 'utf8')).toBe('three');
    expect(saveDocument(file, 'mine', 9_000)).toMatchObject({ ok: true });
    expect(readFileSync(file, 'utf8')).toBe('mine');
  });

  it('saves a CRLF file with CRLF, and opening one shows LF so it is not marked edited', () => {
    const file = join(dir, 'win.md');
    writeFileSync(file, '# Title\r\n\r\nOne.\r\n');
    const read = readDocument(file);
    if (!read.ok) throw new Error(read.error);
    expect(read.text).toBe('# Title\n\nOne.\n');
    expect(saveDocument(file, `${read.text}Two.\n`, read.mtimeMs).ok).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe('# Title\r\n\r\nOne.\r\nTwo.\r\n');
  });

  it('gives a file deleted while it was open the mark and line endings it had when last read or saved', () => {
    const file = join(dir, 'gone.md');
    const documents = new DocumentGrants();
    documents.grant(1, file);
    const save = (text: string) => documents.save(1, { path: file, text, overReadOnly: false });
    writeFileSync(file, '\ufeff# Hi\r\none\r\ntwo\n');
    expect(documents.read(1, file)).toMatchObject({ ok: true, text: '# Hi\none\ntwo\n' });
    unlinkSync(file);
    expect(save('# Hi\none more\ntwo\n')).toMatchObject({ ok: true });
    expect(readFileSync(file, 'utf8')).toBe('\ufeff# Hi\r\none more\r\ntwo\n');
    // Another app gives it other line endings, and the window saves it before it goes again.
    writeFileSync(file, '# Hi\rone\r');
    expect(save('# Hi\none\ntwo\n')).toMatchObject({ ok: true });
    unlinkSync(file);
    expect(save('# Hi\none\n')).toMatchObject({ ok: true });
    expect(readFileSync(file, 'utf8')).toBe('# Hi\rone\r');
  });

  it('gives a file its last permissions, also when they changed after the window read it', () => {
    const file = join(dir, 'made-private.md');
    const documents = new DocumentGrants();
    documents.grant(1, file);
    writeFileSync(file, 'one\n');
    chmodSync(file, 0o644);
    expect(documents.read(1, file)).toMatchObject({ ok: true });
    chmodSync(file, 0o600);
    unlinkSync(file);
    expect(documents.save(1, { path: file, text: 'two\n', overReadOnly: false })).toMatchObject({ ok: true });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    // And again: the file the save made is the one it knows now.
    chmodSync(file, 0o640);
    unlinkSync(file);
    expect(documents.save(1, { path: file, text: 'three\n', overReadOnly: false })).toMatchObject({ ok: true });
    expect(statSync(file).mode & 0o777).toBe(0o640);
    documents.closed(1);
  });

  it('gives a file deleted while it was open its permissions back', () => {
    const file = join(dir, 'private.md');
    const documents = new DocumentGrants();
    documents.grant(1, file);
    const save = (text: string) => documents.save(1, { path: file, text, overReadOnly: false });
    const mode = () => (statSync(file).mode & 0o777).toString(8);
    for (const kept of [0o600, 0o440]) {
      writeFileSync(file, 'one\n');
      chmodSync(file, kept);
      expect(documents.read(1, file)).toMatchObject({ ok: true });
      unlinkSync(file);
      expect(save('two\n')).toMatchObject({ ok: true });
      expect(readFileSync(file, 'utf8')).toBe('two\n');
      expect(mode()).toBe(kept.toString(8));
      unlinkSync(file);
    }
    // Changed by another program while the window saves: the latest is what it had.
    writeFileSync(file, 'one\n', { mode: 0o644 });
    chmodSync(file, 0o644);
    expect(save('two\n')).toMatchObject({ ok: true });
    unlinkSync(file);
    expect(save('three\n')).toMatchObject({ ok: true });
    expect(mode()).toBe('644');
  });

  it.runIf(process.platform === 'darwin')('gives a file deleted while it was open its Finder tags back', () => {
    const TAGS = 'com.apple.metadata:_kMDItemUserTags';
    const file = join(dir, 'tagged.md');
    const plain = join(dir, 'plain.md');
    const documents = new DocumentGrants();
    // A binary property list holding ["Red\n6"], as Finder writes it.
    const red = '62706c6973743030a101555265640a36080a0000000000000101000000000000000200000000000000000000000000000010';
    writeFileSync(file, 'one\n', { mode: 0o444 });
    chmodSync(file, 0o644);
    execFileSync('/usr/bin/xattr', ['-wx', TAGS, red, file]);
    chmodSync(file, 0o444);
    writeFileSync(plain, 'one\n');
    for (const path of [file, plain]) {
      documents.grant(1, path);
      expect(documents.read(1, path)).toMatchObject({ ok: true });
      unlinkSync(path);
      expect(documents.save(1, { path, text: 'two\n', overReadOnly: false })).toMatchObject({ ok: true });
    }
    const tags = execFileSync('/usr/bin/xattr', ['-px', TAGS, file], { encoding: 'utf8' });
    expect(tags.replace(/\s/g, '').toLowerCase()).toBe(red);
    expect(statSync(file).mode & 0o777).toBe(0o444);
    expect(execFileSync('/usr/bin/xattr', [plain], { encoding: 'utf8' })).not.toContain(TAGS);
  });

  it('gives a file another program rewrote as UTF-16 the line endings it had here, not a mix', () => {
    const file = join(dir, 'utf16.md');
    const documents = new DocumentGrants();
    documents.grant(1, file);
    for (const [ending, text] of [
      ['\n', 'one\ntwo\nthree\n'],
      ['\r\n', 'one\r\ntwo\r\nthree\r\n'],
    ]) {
      writeFileSync(file, text);
      expect(documents.read(1, file)).toMatchObject({ ok: true });
      writeFileSync(file, Buffer.from(`\ufeffone\r\ntwo\r\nthree\r\n`, 'utf16le'));
      expect(documents.save(1, { path: file, text: 'one\ntwo\n3\n', overReadOnly: false })).toMatchObject({ ok: true });
      expect(readFileSync(file, 'utf8')).toBe(['one', 'two', '3', ''].join(ending));
    }
    writeFileSync(file, Buffer.from(`\ufeffone\r\ntwo\r\n`, 'utf16le'));
    expect(saveDocument(file, 'one\ntwo\n', undefined)).toMatchObject({ ok: true });
    expect(readFileSync(file, 'utf8')).toBe('one\ntwo\n');
  });

  it('refuses UTF-16 without a byte-order mark, which would open with a gap after every letter', () => {
    const file = join(dir, 'utf16-bare.md');
    const documents = new DocumentGrants();
    documents.grant(1, file);
    const forms = [Buffer.from('one\r\ntwo\r\n', 'utf16le'), Buffer.from('one\r\ntwo\r\n', 'utf16le').swap16()];
    for (const bytes of [...forms, Buffer.from('\u2014 one\r\ntwo\r\n', 'utf16le')]) {
      writeFileSync(file, bytes);
      expect(readDocument(file)).toMatchObject({ ok: false, error: expect.stringContaining('is not UTF-8 text') });
    }
    // Rewritten so while the window has it, a save gives it the endings it had, not a mix.
    for (const bytes of forms) {
      writeFileSync(file, 'one\ntwo\n');
      expect(documents.read(1, file)).toMatchObject({ ok: true });
      writeFileSync(file, bytes);
      expect(documents.save(1, { path: file, text: 'one\n2\n', overReadOnly: false })).toMatchObject({ ok: true });
      expect(readFileSync(file, 'utf8')).toBe('one\n2\n');
    }
    // One stray NUL in a line is no reason to refuse a file.
    writeFileSync(file, 'one t\0wo\n');
    expect(readDocument(file)).toMatchObject({ ok: true, text: 'one t\0wo\n' });
  });

  it('keeps every byte-order mark a file starts with', () => {
    const file = join(dir, 'marks.md');
    writeFileSync(file, '\ufeff\ufeff# Hi\none\n');
    expect(readDocument(file)).toMatchObject({ ok: true, text: '# Hi\none\n' });
    expect(saveDocument(file, '# Hi\n1\n', undefined)).toMatchObject({ ok: true });
    expect(readFileSync(file, 'utf8')).toBe('\ufeff\ufeff# Hi\n1\n');
    // One pasted into the page is not the file's.
    writeFileSync(file, 'one\n');
    expect(saveDocument(file, '\ufefftwo\n', undefined)).toMatchObject({ ok: true });
    expect(readFileSync(file, 'utf8')).toBe('two\n');
  });

  it('keeps every other line as it was however much is pasted, wherever else the text was edited', () => {
    const file = join(dir, 'mixed.md');
    const old = Array.from({ length: 4_000 }, (_, i) => `line ${i}${i % 7 ? '\r\n' : '\n'}${i % 5 ? '' : '\n'}`);
    const pasted = Array.from({ length: 3_000 }, (_, i) => (i % 3 ? `new ${i}\n` : '\n'));
    writeFileSync(file, old.join(''));
    const edited = [...pasted, ...old.map((l) => l.replaceAll('\r\n', '\n'))].join('').replace('line 3999', 'last');
    expect(saveDocument(file, edited, undefined)).toMatchObject({ ok: true });
    const saved = readFileSync(file, 'utf8');
    expect(saved.endsWith(old.join('').replace('line 3999', 'last'))).toBe(true);
    expect(saved.replaceAll('\r\n', '\n')).toBe(edited);
  });

  it('keeps the ending of a line whose neighbour says the same and was edited', () => {
    const file = join(dir, 'same.md');
    for (const [text, saved] of [
      ['a\nsame!\nsame\nb\n', 'a\r\nsame!\r\nsame\nb\n'],
      ['a\nsame\nsame!\nb\n', 'a\r\nsame\r\nsame!\nb\n'],
    ]) {
      writeFileSync(file, 'a\r\nsame\r\nsame\nb\n');
      expect(saveDocument(file, text, undefined)).toMatchObject({ ok: true });
      expect(readFileSync(file, 'utf8')).toBe(saved);
    }
  });

  it('keeps LF files LF', () => {
    const lf = join(dir, 'lf.md');
    writeFileSync(lf, 'a\nb\n');
    saveDocument(lf, 'a\nb\nc\n', undefined);
    expect(readFileSync(lf, 'utf8')).toBe('a\nb\nc\n');
  });

  it('shows a file that mixes line endings with LF, and an edit keeps the ending of every other line', () => {
    const file = join(dir, 'mixed.md');
    const mixed = 'one\r\ntwo\nthree\r\nfour\rfive\n\r\nlast';
    writeFileSync(file, mixed);
    const read = readDocument(file);
    if (!read.ok) throw new Error(read.error);
    expect(read.text).toBe('one\ntwo\nthree\nfour\nfive\n\nlast');
    const saved = (text: string) => {
      writeFileSync(file, mixed);
      expect(saveDocument(file, text, undefined)).toMatchObject({ ok: true });
      return readFileSync(file, 'utf8');
    };
    expect(saved(read.text)).toBe(mixed);
    // A letter in one line, in two lines far apart, a line added, a line taken out, and text after the last line.
    expect(saved(read.text.replace('two', 'two!'))).toBe(mixed.replace('two', 'two!'));
    expect(saved(read.text.replace('one', 'One').replace('last', 'Last'))).toBe(
      mixed.replace('one', 'One').replace('last', 'Last'),
    );
    expect(saved(read.text.replace('three\n', 'three\nnew\n'))).toBe(mixed.replace('three\r\n', 'three\r\nnew\r\n'));
    expect(saved(read.text.replace('two\n', ''))).toBe(mixed.replace('two\n', ''));
    expect(saved(`${read.text}\nmore\n`)).toBe(`${mixed}\r\nmore\r\n`);
  });

  it('keeps a blank line that would join the ending of the line above', () => {
    const file = join(dir, 'cr.md');
    writeFileSync(file, 'a\rb\n\n');
    expect(saveDocument(file, 'a\n\n\n', undefined)).toMatchObject({ ok: true });
    expect(readDocument(file)).toMatchObject({ text: 'a\n\n\n' });
  });

  it.runIf(process.platform === 'darwin')('keeps extended attributes, the mode, and goes through a symlink', () => {
    const real = join(dir, 'tagged.md');
    const link = join(dir, 'tagged-link.md');
    writeFileSync(real, 'one\n');
    chmodSync(real, 0o640);
    symlinkSync(real, link);
    execFileSync('xattr', ['-w', 'com.apple.metadata:_kMDItemUserTags', 'Important', real]);
    const read = readDocument(link);
    if (!read.ok) throw new Error(read.error);
    expect(saveDocument(link, 'two\n', read.mtimeMs).ok).toBe(true);
    expect(readFileSync(real, 'utf8')).toBe('two\n');
    expect(execFileSync('xattr', [real], { encoding: 'utf8' })).toContain('com.apple.metadata:_kMDItemUserTags');
    expect(statSync(real).mode & 0o777).toBe(0o640);
    expect(realpathSync(link)).toBe(real);
  });

  it('asks before saving over a read-only file, then keeps it read-only and leaves no temporary file behind', () => {
    const file = join(dir, 'ro.md');
    const link = join(dir, 'ro-link.md');
    writeFileSync(file, 'old');
    chmodSync(file, 0o444);
    symlinkSync(file, link);
    const { mtimeMs } = readDocument(file) as { mtimeMs: number };
    for (const path of [file, link])
      expect(saveDocument(path, 'new', mtimeMs)).toEqual({
        ok: false,
        ask: { kind: 'readOnly', mtimeMs },
        error: expect.stringContaining('read-only'),
      });
    expect(readFileSync(file, 'utf8')).toBe('old');
    expect(saveDocument(link, 'new', mtimeMs, true)).toMatchObject({ ok: true });
    expect(readFileSync(file, 'utf8')).toBe('new');
    expect(statSync(file).mode & 0o777).toBe(0o444);
    expect(realpathSync(link)).toBe(file);
    expect(readdirSync(dir).filter((n) => n.includes('.tmp'))).toEqual([]);
  });

  it('refuses to save over a named pipe, without waiting on it (#321)', () => {
    const path = join(dir, 'pipe.md');
    execFileSync('mkfifo', [path]);
    // Serves each open of the pipe, so a save that does read or copy it returns and fails here instead of hanging.
    const serve = 'trap "" PIPE; while :; do printf piped > "$0"; sleep 0.2; done';
    const writer = spawn('sh', ['-c', serve, path], { stdio: 'ignore' });
    try {
      expect(saveDocument(path, 'new\n', undefined, true)).toEqual({ ok: false, error: `${path} is not a file.` });
      expect(statSync(path).isFIFO()).toBe(true);
    } finally {
      writer.kill('SIGKILL');
    }
  });

  it('asks about a change on disk even when saving over a read-only file was allowed', () => {
    const file = join(dir, 'ro.md');
    writeFileSync(file, 'theirs');
    chmodSync(file, 0o444);
    expect(saveDocument(file, 'mine', 1, true)).toMatchObject({ ok: false, ask: { kind: 'changed' } });
    expect(readFileSync(file, 'utf8')).toBe('theirs');
  });

  it.runIf(process.platform === 'darwin')(
    'says how to unlock a file locked in Finder, and leaves nothing behind',
    () => {
      const file = join(dir, 'locked.md');
      writeFileSync(file, 'old');
      execFileSync('chflags', ['uchg', file]);
      try {
        for (const overReadOnly of [false, true])
          expect(saveDocument(file, 'new', undefined, overReadOnly)).toEqual({
            ok: false,
            error: expect.stringContaining('Get Info'),
          });
        expect(readFileSync(file, 'utf8')).toBe('old');
        expect(readdirSync(dir)).toEqual(['locked.md']);
      } finally {
        execFileSync('chflags', ['nouchg', file]);
      }
    },
  );

  it('writes through a symlink to the real file, leaving the link in place', () => {
    const real = join(dir, 'real.md');
    const link = join(dir, 'link.md');
    writeFileSync(real, 'a');
    symlinkSync(real, link);
    const { mtimeMs } = readDocument(link) as { mtimeMs: number };
    expect(saveDocument(link, 'b', mtimeMs)).toMatchObject({ ok: true });
    expect(readFileSync(real, 'utf8')).toBe('b');
    expect(realpathSync(link)).toBe(real);
  });
});

describe('asSaveRequest', () => {
  /** Opens `path` in a window, runs `meanwhile`, and saves `text` as that window does. */
  const saveAfter = (path: string, meanwhile: () => void, text: string) => {
    const grants = new DocumentGrants();
    grants.grant(1, path);
    const read = grants.read(1, path);
    if (!read.ok) throw new Error(read.error);
    meanwhile();
    return grants.save(1, { path, text, mtimeMs: read.mtimeMs, overReadOnly: false });
  };

  it('keeps a link whose file was deleted, and writes the file it names again', () => {
    const real = join(dir, 'real.md');
    const link = join(dir, 'link.md');
    const linkToLink = join(dir, 'link2.md');
    writeFileSync(real, 'old\n');
    symlinkSync('real.md', link);
    symlinkSync(link, linkToLink);
    expect(saveAfter(linkToLink, () => unlinkSync(real), 'mine\n')).toMatchObject({ ok: true });
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(lstatSync(linkToLink).isSymbolicLink()).toBe(true);
    expect(readFileSync(real, 'utf8')).toBe('mine\n');
  });

  it('follows a link from the folder it is really in, and leaves one that leads back to itself', () => {
    mkdirSync(join(dir, 'a', 'b'), { recursive: true });
    const real = join(dir, 'a', 'real.md');
    writeFileSync(real, 'old\n');
    symlinkSync('../real.md', join(dir, 'a', 'b', 'link.md'));
    symlinkSync(join(dir, 'a', 'b'), join(dir, 'short'));
    expect(saveAfter(join(dir, 'short', 'link.md'), () => unlinkSync(real), 'mine\n')).toMatchObject({ ok: true });
    expect(readFileSync(real, 'utf8')).toBe('mine\n');

    const loop = join(dir, 'loop.md');
    symlinkSync('loop.md', loop);
    expect(saveDocument(loop, 'mine\n', undefined)).toEqual({
      ok: false,
      error: `Quail could not save ${loop}: it is a link that leads back to itself.`,
    });
    expect(lstatSync(loop).isSymbolicLink()).toBe(true);
  });

  it('writes nothing where a link leads that took the place of the document since', () => {
    const file = join(dir, 'project', 'plan.md');
    const outside = join(dir, 'outside.txt');
    mkdirSync(join(dir, 'project'));
    writeFileSync(file, 'old\n');
    const swap = () => {
      unlinkSync(file);
      symlinkSync(outside, file);
    };
    expect(saveAfter(file, swap, 'mine\n')).toMatchObject({ ok: true });
    expect(existsSync(outside)).toBe(false);
    expect(lstatSync(file).isSymbolicLink()).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe('mine\n');
  });

  it('asks when the document’s path leads to another file now, whatever its time, and never writes that file', () => {
    const file = join(dir, 'plan.md');
    const other = join(dir, 'other.txt');
    const grants = new DocumentGrants();
    grants.grant(1, file);
    const save = (overFile?: string) =>
      grants.save(1, { path: file, text: 'mine\n', mtimeMs, overReadOnly: false, overFile });
    writeFileSync(file, 'old\n');
    writeFileSync(other, 'theirs\n');
    utimesSync(file, 1000, 1000);
    utimesSync(other, 1000, 1000);
    const { mtimeMs } = grants.read(1, file) as { mtimeMs: number };
    unlinkSync(file);
    symlinkSync(other, file);
    const asked = {
      ok: false,
      ask: { kind: 'changed', mtimeMs, file: other },
      error: expect.stringContaining('changed'),
    };
    // Asked each time, until the answer names the file that was asked about.
    expect(save()).toEqual(asked);
    expect(save()).toEqual(asked);
    expect(save(join(dir, 'third.txt'))).toEqual(asked);
    expect(readFileSync(other, 'utf8')).toBe('theirs\n');
    expect(save(other)).toMatchObject({ ok: true });
    expect(readFileSync(other, 'utf8')).toBe('theirs\n');
    expect(lstatSync(file).isSymbolicLink()).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe('mine\n');
    grants.closed(1);
  });

  it.each([false, true])('writes nothing through a folder that became a link (a file is there: %s)', (there) => {
    const folder = join(dir, 'docs');
    const outside = join(dir, 'outside');
    const file = join(folder, 'plan.md');
    mkdirSync(folder);
    mkdirSync(outside);
    writeFileSync(file, 'old\n');
    if (there) writeFileSync(join(outside, 'plan.md'), 'theirs\n');
    const grants = new DocumentGrants();
    grants.grant(1, file);
    const { mtimeMs } = grants.read(1, file) as { mtimeMs: number };
    const save = (from: number, overFile?: string) =>
      grants.save(1, { path: file, text: 'mine\n', mtimeMs: from, overReadOnly: false, overFile });
    renameSync(folder, join(dir, 'moved'));
    symlinkSync(outside, folder);
    let saved = save(mtimeMs);
    if (there) {
      // Asked first, so that Reload is offered; a yes still writes nothing.
      expect(saved).toMatchObject({ ok: false, ask: { kind: 'changed', file: join(outside, 'plan.md') } });
      saved = save(statSync(file).mtimeMs, join(outside, 'plan.md'));
    }
    expect(saved).toEqual({ ok: false, error: expect.stringContaining('its folder leads to another place') });
    expect(readdirSync(outside)).toEqual(there ? ['plan.md'] : []);
    if (there) expect(readFileSync(join(outside, 'plan.md'), 'utf8')).toBe('theirs\n');
    // The folder back in its place, the document is saved there.
    unlinkSync(folder);
    renameSync(join(dir, 'moved'), folder);
    expect(save(mtimeMs)).toMatchObject({ ok: true });
    expect(readFileSync(file, 'utf8')).toBe('mine\n');
    grants.closed(1);
  });

  it('writes nothing through a link left under the name a hidden copy could have', () => {
    const file = join(dir, 'plan.md');
    const other = join(dir, 'other.txt');
    writeFileSync(file, 'old\n');
    writeFileSync(other, 'theirs\n');
    symlinkSync(other, join(dir, `.plan.md.quail-${process.pid}.tmp`));
    expect(saveDocument(file, 'mine\n', undefined)).toMatchObject({ ok: true });
    expect(readFileSync(other, 'utf8')).toBe('theirs\n');
    expect(lstatSync(file).isSymbolicLink()).toBe(false);
  });

  it('names a file or a folder on one line in every reason, in the order the name is written', () => {
    // The narrow space macOS puts in a screenshot's name is ordinary, and stays.
    const [name, shown] = ['9.38\u202Fa\u202Efdp\nb', '9.38\u202Fa\\u202efdp\\nb'];
    const odd = join(dir, name);
    mkdirSync(odd);
    const file = join(odd, `${name}.md`);
    const reasons: string[] = [];
    const say = (answer: { ok: boolean; error?: string }) => reasons.push(answer.error ?? 'none');
    say(readDocument(odd));
    say(readDocument(file));
    writeFileSync(file, Buffer.from([0xff, 0xfe, 0x41]));
    say(readDocument(file));
    writeFileSync(file, 'x'.repeat(MAX_DOCUMENT_BYTES + 1));
    say(readDocument(file));
    say(saveDocument(odd, 'new', undefined));
    writeFileSync(file, 'old');
    say(saveDocument(file, 'new', 1));
    chmodSync(file, 0o444);
    say(saveDocument(file, 'new', undefined));
    const loop = join(odd, 'loop.md');
    symlinkSync('loop.md', loop);
    say(saveDocument(loop, 'new', undefined));
    say(saveDocument(join(odd, 'gone', 'plan.md'), 'new', undefined));
    expect(reasons).toHaveLength(9);
    for (const reason of reasons) {
      expect(reason).toContain(shown);
      expect(reason).not.toMatch(/[\n\u202E]/);
    }
  });

  it('says why when the folder a link names is gone, and keeps the link', () => {
    const link = join(dir, 'link.md');
    mkdirSync(join(dir, 'gone'));
    writeFileSync(join(dir, 'gone', 'real.md'), 'old\n');
    symlinkSync(join(dir, 'gone', 'real.md'), link);
    const saved = saveAfter(link, () => rmSync(join(dir, 'gone'), { recursive: true }), 'mine\n');
    expect(saved).toEqual({
      ok: false,
      error: `Quail could not save ${link}: the folder ${join(dir, 'gone')} does not exist.`,
    });
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
  });

  it.runIf(process.platform === 'darwin')(
    'says why a file whose access list forbids deleting it was not saved, and leaves no copy beside it',
    () => {
      const file = join(dir, 'kept.md');
      writeFileSync(file, 'old');
      execFileSync('/bin/chmod', ['+a', 'everyone deny delete', file]);
      try {
        expect(saveDocument(file, 'new', undefined)).toEqual({
          ok: false,
          error: `Quail could not save ${file}: an access list forbids replacing it. Run chmod -N on it in a terminal to remove its list, then save again.`,
        });
        expect(readFileSync(file, 'utf8')).toBe('old');
        expect(readdirSync(dir)).toEqual(['kept.md']);
      } finally {
        execFileSync('/bin/chmod', ['-RN', dir]);
      }
    },
  );

  it.runIf(process.platform === 'darwin')(
    'names the folder whose access list forbids it, and leaves no copy there',
    () => {
      const file = join(dir, 'kept.md');
      writeFileSync(file, 'old');
      execFileSync('/bin/chmod', ['+a', 'everyone deny delete_child', dir]);
      try {
        expect(saveDocument(file, 'new', undefined)).toEqual({
          ok: false,
          error: `Quail could not save ${file}: an access list on its folder forbids replacing it. Run chmod -N '${dir}' in a terminal to remove that list, then save again.`,
        });
        expect(readFileSync(file, 'utf8')).toBe('old');
        expect(readdirSync(dir)).toEqual(['kept.md']);
        // A new file needs nothing deleted: a document that went comes back, without a copy beside it.
        execFileSync('/bin/chmod', ['-N', dir]);
        const back = saveAfter(
          file,
          () => {
            unlinkSync(file);
            execFileSync('/bin/chmod', ['+a', 'everyone deny delete_child', dir]);
          },
          'mine\n',
        );
        expect(back).toMatchObject({ ok: true });
        expect(readdirSync(dir)).toEqual(['kept.md']);
        // Nor does it get a right of its own that its folder doesn't give.
        expect(execFileSync('/bin/ls', ['-le', file], { encoding: 'utf8' })).not.toContain('allow');
      } finally {
        execFileSync('/bin/chmod', ['-RN', dir]);
      }
    },
  );

  it('reads a save request field by field', () => {
    expect(asSaveRequest({ path: '/a.md', text: 'x', mtimeMs: 1, overReadOnly: true })).toEqual({
      path: '/a.md',
      text: 'x',
      mtimeMs: 1,
      overReadOnly: true,
    });
    expect(asSaveRequest({ path: '/a.md', text: 'x', overReadOnly: false, overFile: '/b.md' })).toEqual({
      path: '/a.md',
      text: 'x',
      overReadOnly: false,
      overFile: '/b.md',
    });
    expect(asSaveRequest({ path: '/a.md', text: 'x', overReadOnly: 'yes' })).toEqual({
      path: '/a.md',
      text: 'x',
      overReadOnly: false,
    });
    for (const bad of [
      null,
      'x',
      { path: 1, text: 'x' },
      { path: '/a.md', text: 2 },
      { path: '/a.md', text: 'x', mtimeMs: 'n' },
      { path: '/a.md', text: 'x', overFile: 1 },
    ])
      expect(asSaveRequest(bad)).toBeUndefined();
  });
});

describe('documentView', () => {
  it('is edited when the text differs from what was last read or saved', () => {
    expect(documentView({ saved: 'a', text: 'a' }).edited).toBe(false);
    expect(documentView({ saved: 'a', text: 'ab' }).edited).toBe(true);
  });

  it('titles the window with the file name, marked while edited', () => {
    expect(documentTitle('/x/notes.md', false)).toBe('notes.md');
    expect(documentTitle('/x/notes.md', true)).toBe('notes.md — Edited');
    expect(documentTitle('/x/a\u202efdp\n.md', false)).toBe('a\\u202efdp\\n.md');
  });

  it('shows the editor beside the preview on a wide window, alone on a narrow one', () => {
    expect(splitMode(1100)).toBe('split');
    expect(splitMode(600)).toBe('stacked');
  });
});

describe('Save in the menu', () => {
  it('sends save to the focused window with ⌘S', () => {
    const sent: unknown[] = [];
    const file = menuTemplate({ recent: [] }, 'darwin', (c) => sent.push(c)).find((m) => m.label === 'File');
    const items = file?.submenu as { label?: string; accelerator?: string; click?: () => void }[];
    const save = items.find((i) => i.label === 'Save');
    expect(save?.accelerator).toBe('CmdOrCtrl+S');
    save?.click?.();
    const open = items.find((i) => i.label === 'Open File…');
    open?.click?.();
    expect(sent).toEqual([{ kind: 'save' }, 'openFileDialog']);
  });

  it('is nothing for a page that is not a document', () => {
    expect(commandAction({ kind: 'save' }, {})).toBeUndefined();
  });
});

describe('the command that removes a folder’s access list', () => {
  it('names the folder as a shell reads it', () => {
    expect(removeListAdvice('/a/My $5 "notes"')).toBe(
      `Run chmod -N '/a/My $5 "notes"' in a terminal to remove that list`,
    );
    expect(removeListAdvice("/a/it's")).toBe(`Run chmod -N '/a/it'\\''s' in a terminal to remove that list`);
  });

  it('gives no name to copy when the folder’s cannot be shown as it is', () => {
    expect(removeListAdvice('/a/one\ntwo')).toBe('Run chmod -N on that folder in a terminal to remove that list');
  });
});
