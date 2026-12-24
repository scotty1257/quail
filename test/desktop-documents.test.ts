import { execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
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
    ]) {
      const file = join(dir, 'u.md');
      writeFileSync(file, bytes);
      const read = readDocument(file);
      if (!read.ok) throw new Error(read.error);
      expect(saveDocument(file, read.text, read.mtimeMs, false).ok).toBe(true);
      expect(readFileSync(file)).toEqual(bytes);
    }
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
    const saved = saveDocument(file, 'new', mtimeMs, false);
    expect(saved).toEqual({ ok: true, mtimeMs: statSync(file).mtimeMs });
    expect(readFileSync(file, 'utf8')).toBe('new');
    expect(statSync(file).mode & 0o777).toBe(0o640);
  });

  it('refuses to overwrite a file changed on disk since it was read, unless told to', () => {
    const file = join(dir, 'a.md');
    writeFileSync(file, 'one');
    const { mtimeMs } = readDocument(file) as { mtimeMs: number };
    writeFileSync(file, 'two');
    utimesSync(file, new Date(), new Date(Date.now() + 5000));
    expect(saveDocument(file, 'mine', mtimeMs, false)).toEqual({ ok: false, changed: true, error: expect.any(String) });
    expect(readFileSync(file, 'utf8')).toBe('two');
    expect(saveDocument(file, 'mine', mtimeMs, true)).toMatchObject({ ok: true });
    expect(readFileSync(file, 'utf8')).toBe('mine');
  });

  it('saves a CRLF file with CRLF, and opening one shows LF so it is not marked edited', () => {
    const file = join(dir, 'win.md');
    writeFileSync(file, '# Title\r\n\r\nOne.\r\n');
    const read = readDocument(file);
    if (!read.ok) throw new Error(read.error);
    expect(read.text).toBe('# Title\n\nOne.\n');
    expect(saveDocument(file, `${read.text}Two.\n`, read.mtimeMs, false).ok).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe('# Title\r\n\r\nOne.\r\nTwo.\r\n');
  });

  it('keeps LF files LF', () => {
    const lf = join(dir, 'lf.md');
    writeFileSync(lf, 'a\nb\n');
    saveDocument(lf, 'a\nb\nc\n', undefined, true);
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
      expect(saveDocument(file, text, undefined, true)).toMatchObject({ ok: true });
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
    expect(saveDocument(file, 'a\n\n\n', undefined, true)).toMatchObject({ ok: true });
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
    expect(saveDocument(link, 'two\n', read.mtimeMs, false).ok).toBe(true);
    expect(readFileSync(real, 'utf8')).toBe('two\n');
    expect(execFileSync('xattr', [real], { encoding: 'utf8' })).toContain('com.apple.metadata:_kMDItemUserTags');
    expect(statSync(real).mode & 0o777).toBe(0o640);
    expect(realpathSync(link)).toBe(real);
  });

  it('saves a read-only file, keeping it read-only, and leaves no temporary file behind', () => {
    const file = join(dir, 'ro.md');
    writeFileSync(file, 'old');
    chmodSync(file, 0o444);
    const { mtimeMs } = readDocument(file) as { mtimeMs: number };
    expect(saveDocument(file, 'new', mtimeMs, false)).toMatchObject({ ok: true });
    expect(readFileSync(file, 'utf8')).toBe('new');
    expect(statSync(file).mode & 0o777).toBe(0o444);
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

  it('writes through a symlink to the real file, leaving the link in place', () => {
    const real = join(dir, 'real.md');
    const link = join(dir, 'link.md');
    writeFileSync(real, 'a');
    symlinkSync(real, link);
    const { mtimeMs } = readDocument(link) as { mtimeMs: number };
    expect(saveDocument(link, 'b', mtimeMs, false)).toMatchObject({ ok: true });
    expect(readFileSync(real, 'utf8')).toBe('b');
    expect(realpathSync(link)).toBe(real);
  });
});

describe('asSaveRequest', () => {
  it('reads a save request field by field', () => {
    expect(asSaveRequest({ path: '/a.md', text: 'x', mtimeMs: 1, force: false })).toEqual({
      path: '/a.md',
      text: 'x',
      mtimeMs: 1,
      force: false,
    });
    expect(asSaveRequest({ path: '/a.md', text: 'x' })).toEqual({ path: '/a.md', text: 'x', force: false });
    for (const bad of [
      null,
      'x',
      { path: 1, text: 'x' },
      { path: '/a.md', text: 2 },
      { path: '/a.md', text: 'x', mtimeMs: 'n' },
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
