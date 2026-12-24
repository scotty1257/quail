import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubHome, tempDir, toolCtx } from './helpers';

/** Runs once, just after a file was read: the instant between a comparison and the write that follows it. */
const race = vi.hoisted(() => ({ afterRead: undefined as undefined | (() => void) }));
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>();
  return {
    ...real,
    readFile: async (...args: Parameters<typeof real.readFile>) => {
      const read = await real.readFile(...args);
      const then = race.afterRead;
      race.afterRead = undefined;
      then?.();
      return read;
    },
  };
});

const { openFileHistory } = await import('../src/agent/filehistory');
const { cmdUndo } = await import('../src/interaction/slash/history');
const { editFileTool, undoLast, undoOverwrite, writeFileTool } = await import('../src/tools/edit');

type Tool = { run: (a: never, c: never) => Promise<unknown> };
const run = (tool: Tool, args: object, cwd: string) => tool.run(args as never, toolCtx(cwd) as never);

beforeEach(async () => {
  stubHome(tempDir('home'));
  while (await undoLast('')); // the undo stack is shared by every test in the file
});
afterEach(() => vi.unstubAllEnvs());

describe('/undo over later changes', () => {
  it('reports what is on disk and what undo would write, and writes nothing by itself', async () => {
    const proj = tempDir('proj');
    const file = join(proj, 'a.txt');
    writeFileSync(file, 'one\n');
    await run(editFileTool, { path: 'a.txt', old_string: 'one', new_string: 'two' }, proj);
    writeFileSync(file, 'three\n'); // saved in the user's editor
    const r = await undoLast('');
    expect(r && !r.ok && r.conflict).toBeTruthy();
    const c = r && !r.ok ? r.conflict! : undefined;
    expect(c?.now).toEqual({ kind: 'file', bytes: Buffer.from('three\n') });
    expect(c?.restored).toEqual({ kind: 'file', bytes: Buffer.from('one\n') });
    expect(readFileSync(file, 'utf8')).toBe('three\n');
  });

  it('overwrites only when asked to, with the content from before quail’s edit', async () => {
    const proj = tempDir('proj');
    const file = join(proj, 'a.txt');
    writeFileSync(file, 'one\n');
    await run(editFileTool, { path: 'a.txt', old_string: 'one', new_string: 'two' }, proj);
    writeFileSync(file, 'three\n');
    const r = await undoLast('');
    const c = r && !r.ok ? r.conflict! : undefined;
    expect(await undoOverwrite(c!)).toMatchObject({ ok: true });
    expect(readFileSync(file, 'utf8')).toBe('one\n');
  });

  it('refuses to overwrite when the file changed again while the dialog was open, and keeps the change to undo', async () => {
    const proj = tempDir('proj');
    const file = join(proj, 'a.txt');
    writeFileSync(file, 'one\n');
    await run(editFileTool, { path: 'a.txt', old_string: 'one', new_string: 'two' }, proj);
    writeFileSync(file, 'three\n');
    const r = await undoLast('');
    writeFileSync(file, 'four\n');
    const again = await undoOverwrite(r && !r.ok ? r.conflict! : (undefined as never));
    expect(again).toMatchObject({ ok: false });
    expect(again.ok ? '' : again.reason).toMatch(/changed again/);
    expect(readFileSync(file, 'utf8')).toBe('four\n');
    // /undo shows the new state next time.
    const next = await undoLast('');
    expect(next && !next.ok && next.conflict?.now).toEqual({ kind: 'file', bytes: Buffer.from('four\n') });
  });

  it('treats a file deleted since as a conflict, and overwriting brings it back', async () => {
    const proj = tempDir('proj');
    const file = join(proj, 'a.txt');
    writeFileSync(file, 'one\n');
    await run(editFileTool, { path: 'a.txt', old_string: 'one', new_string: 'two' }, proj);
    rmSync(file);
    const r = await undoLast('');
    const c = r && !r.ok ? r.conflict! : undefined;
    expect(c?.now).toEqual({ kind: 'missing' });
    expect(existsSync(file)).toBe(false);
    expect(await undoOverwrite(c!)).toMatchObject({ ok: true });
    expect(readFileSync(file, 'utf8')).toBe('one\n');
  });

  it('treats a symlink in the file’s place as a conflict, and overwriting replaces the link, not its target', async () => {
    const proj = tempDir('proj');
    const outside = join(tempDir('outside'), 'target.txt');
    writeFileSync(outside, 'theirs\n');
    await run(writeFileTool, { path: 'b.txt', content: 'new\n' }, proj);
    const file = join(proj, 'b.txt');
    rmSync(file);
    symlinkSync(outside, file);
    const r = await undoLast('');
    const c = r && !r.ok ? r.conflict! : undefined;
    expect(c?.now).toMatchObject({ kind: 'symlink', target: outside });
    expect(c?.restored).toEqual({ kind: 'missing' });
    expect(await undoOverwrite(c!)).toMatchObject({ ok: true });
    expect(existsSync(file)).toBe(false);
    expect(readFileSync(outside, 'utf8')).toBe('theirs\n');
  });

  it('refuses outright when a directory took the file’s place: there is nothing to overwrite safely', async () => {
    const proj = tempDir('proj');
    await run(writeFileTool, { path: 'c.txt', content: 'new\n' }, proj);
    const file = join(proj, 'c.txt');
    rmSync(file);
    mkdirSync(file);
    const r = await undoLast('');
    expect(r).toMatchObject({ ok: false });
    expect(r && !r.ok && r.conflict).toBeFalsy();
    expect(r && !r.ok && r.reason).toMatch(/directory/);
  });
});

describe('/undo of a file saved in the instant before it is put back (#492)', () => {
  it.each([
    ['edited', editFileTool, { path: 'a.txt', old_string: 'one', new_string: 'two' }],
    ['created', writeFileTool, { path: 'b.txt', content: 'new\n' }],
  ])('asks about one quail %s, and leaves it', async (_, tool, args) => {
    const proj = tempDir('proj');
    const file = join(proj, args.path);
    writeFileSync(join(proj, 'a.txt'), 'one\n');
    await run(tool, args, proj);
    race.afterRead = () => writeFileSync(file, 'saved just now\n');
    const r = await undoLast('');
    expect(readFileSync(file, 'utf8')).toBe('saved just now\n');
    expect(r && !r.ok && r.conflict?.now).toEqual({ kind: 'file', bytes: Buffer.from('saved just now\n') });
  });

  it('writes nothing over it after the owner chose to overwrite what was there before', async () => {
    const proj = tempDir('proj');
    const file = join(proj, 'a.txt');
    writeFileSync(file, 'one\n');
    await run(editFileTool, { path: 'a.txt', old_string: 'one', new_string: 'two' }, proj);
    writeFileSync(file, 'three\n');
    const r = await undoLast('');
    race.afterRead = () => writeFileSync(file, 'saved just now\n');
    const again = await undoOverwrite(r && !r.ok ? r.conflict! : (undefined as never));
    expect(readFileSync(file, 'utf8')).toBe('saved just now\n');
    expect(again.ok ? '' : again.reason).toMatch(/changed again/);
    const next = await undoLast('');
    expect(next && !next.ok && next.conflict?.now).toEqual({ kind: 'file', bytes: Buffer.from('saved just now\n') });
  });
});

describe('/undo of a created file', () => {
  it('reports a failed delete instead of saying it was reverted, and keeps the change to try again', async () => {
    const proj = tempDir('proj');
    mkdirSync(join(proj, 'sealed'));
    await run(writeFileTool, { path: 'sealed/new.txt', content: 'hi\n' }, proj);
    chmodSync(join(proj, 'sealed'), 0o555); // the folder won't let the file go
    try {
      expect(await undoLast('')).toMatchObject({ ok: false });
      expect(existsSync(join(proj, 'sealed', 'new.txt'))).toBe(true);
    } finally {
      chmodSync(join(proj, 'sealed'), 0o755);
    }
    expect(await undoLast('')).toMatchObject({ ok: true });
    expect(existsSync(join(proj, 'sealed', 'new.txt'))).toBe(false);
  });
});

describe('/undo belongs to one conversation (#223)', () => {
  const inConversation = (conversation: string, cwd: string) => ({ ...toolCtx(cwd), conversation }) as never;

  it('leaves another conversation’s change alone, on another project or the same one', async () => {
    const proj = tempDir('projA');
    const file = join(proj, 'notes.md');
    writeFileSync(file, 'old\n');
    await writeFileTool.run({ path: 'notes.md', content: 'new\n' } as never, inConversation('a', proj));
    expect(await undoLast('b')).toBeUndefined();
    expect(readFileSync(file, 'utf8')).toBe('new\n');
    expect(await undoLast('a')).toMatchObject({ ok: true });
    expect(readFileSync(file, 'utf8')).toBe('old\n');
  });

  it('is what /undo passes: the conversation of the session it is typed in', async () => {
    const proj = tempDir('proj');
    const file = join(proj, 'notes.md');
    writeFileSync(file, 'old\n');
    await writeFileTool.run({ path: 'notes.md', content: 'new\n' } as never, inConversation('mine', proj));
    const notice = vi.fn();
    const undoIn = (id: string) =>
      cmdUndo({
        host: { notice, session: () => ({ id, cwd: proj, history: openFileHistory({ cwd: proj, conversation: id }) }) },
        arg: '',
        cmd: '/undo',
      } as never);
    await undoIn('other');
    expect(notice).toHaveBeenLastCalledWith('Nothing to undo', 'info');
    expect(readFileSync(file, 'utf8')).toBe('new\n');
    await undoIn('mine');
    expect(readFileSync(file, 'utf8')).toBe('old\n');
  });
});
