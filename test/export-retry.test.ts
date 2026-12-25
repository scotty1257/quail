import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DEFAULTS } from '../src/config';
import { createSession } from '../src/modes';
import { runSlash, type SlashHost } from '../src/ui/slash';
import { tempDir } from './helpers';

beforeAll(() => {
  const data = tempDir('export-retry');
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
});
afterAll(() => vi.unstubAllEnvs());

/**
 * A terminal session whose only turn changed a.txt from `a0` to `a1`, and ways to type commands and read notices.
 * `before` runs in the project ahead of the turn, `during` as part of the turn's own edit.
 */
async function edited({ before, during }: { before?: (cwd: string) => void; during?: (cwd: string) => void } = {}) {
  const config = { ...structuredClone(DEFAULTS), grounding: 'off' as const, checkpoints: true };
  const s = createSession({ config, mode: 'code', cwd: tempDir('export-retry-project'), model: 'small' });
  const at = (name: string) => join(s.cwd, name);
  writeFileSync(at('a.txt'), 'a0\n');
  before?.(s.cwd);
  await s.history.startTurn('edit a', s.conversation.view.position());
  s.conversation.apply({
    kind: 'append',
    messages: [
      { role: 'user', kind: 'owner', content: 'edit a' },
      { role: 'assistant', content: 'done' },
    ],
  });
  const endCall = await s.history.begin({ name: 'edit_file', risk: 'write', path: at('a.txt') });
  writeFileSync(at('a.txt'), 'a1\n');
  during?.(s.cwd);
  await endCall();
  await s.history.endTurn();
  const send = vi.fn();
  const notice = vi.fn();
  const screen = { reset: vi.fn(), clear: vi.fn(), clearScreen: vi.fn(), replay: vi.fn(), rerender: vi.fn() };
  const turn = { setBusy: vi.fn(), setPhase: vi.fn(), drainQueue: vi.fn(), prepareSend: vi.fn(async () => ({ send })) };
  const host = {
    s,
    busy: false,
    commands: [],
    isBusy: () => false,
    abortRef: { current: null },
    notice,
    ...screen,
    ...turn,
  };
  return { s, at, send, notice, type: (line: string) => runSlash(line, host as unknown as SlashHost) };
}

describe('/export, then /retry', () => {
  it('keeps the exported file, puts the turn’s own files back, and sends the message again', async () => {
    const { at, send, notice, type } = await edited();
    await type('/export notes.md');
    const exported = readFileSync(at('notes.md'), 'utf8');
    await type('/retry');
    expect(notice).toHaveBeenLastCalledWith('Retrying — restored 1 file first.', 'info');
    expect(send).toHaveBeenCalledTimes(1);
    expect(readFileSync(at('a.txt'), 'utf8')).toBe('a0\n');
    expect(readFileSync(at('notes.md'), 'utf8')).toBe(exported);
  });

  it('still asks about the exported file once it has been changed', async () => {
    const { at, send, notice, type } = await edited();
    await type('/export notes.md');
    writeFileSync(at('notes.md'), 'my own notes\n');
    await type('/retry');
    expect(notice).toHaveBeenLastCalledWith(expect.stringMatching(/^Didn't retry: 1 file .*\(notes\.md\)/), 'warn');
    expect(send).not.toHaveBeenCalled();
    expect(readFileSync(at('notes.md'), 'utf8')).toBe('my own notes\n');
    expect(readFileSync(at('a.txt'), 'utf8')).toBe('a1\n');
  });

  it('a file the turn made and the owner then exported over is theirs too', async () => {
    const { s, at, type } = await edited({ during: (cwd) => writeFileSync(join(cwd, 'made.md'), 'by quail\n') });
    await type('/export made.md');
    const exported = readFileSync(at('made.md'), 'utf8');
    const [cp] = await s.history.checkpoints();
    expect(await s.history.planRestore(cp)).toMatchObject({ changed: ['M\ta.txt'], conflicts: [] });
    expect((await s.history.restore(cp)).changed).toEqual(['M\ta.txt']);
    expect(readFileSync(at('made.md'), 'utf8')).toBe(exported);
  });

  // The checkpoint still holds what the export replaced, so a rewind can bring it back: it has to be offered.
  it('an export over a file that was there before the turn is listed like any other changed file', async () => {
    const own = 'my own notes\n';
    const { s, at, type, send, notice } = await edited({ before: (cwd) => writeFileSync(join(cwd, 'notes.md'), own) });
    await type('/export notes.md');
    const [cp] = await s.history.checkpoints();
    expect(await s.history.planRestore(cp)).toMatchObject({
      changed: ['M\ta.txt', 'M\tnotes.md'],
      conflicts: ['notes.md'],
    });
    await type('/retry');
    expect(notice).toHaveBeenLastCalledWith(expect.stringMatching(/^Didn't retry: 1 file .*\(notes\.md\)/), 'warn');
    expect(send).not.toHaveBeenCalled();
    await s.history.restore(cp);
    expect(readFileSync(at('notes.md'), 'utf8')).toBe(own);
  });

  it('an export outside the project changes nothing about a retry', async () => {
    const { at, type, send } = await edited();
    const elsewhere = join(tempDir('export-elsewhere'), 'notes.md');
    await type(`/export ${elsewhere}`);
    await type('/retry');
    expect(send).toHaveBeenCalledTimes(1);
    expect(existsSync(elsewhere)).toBe(true);
    expect(readFileSync(at('a.txt'), 'utf8')).toBe('a0\n');
  });
});
