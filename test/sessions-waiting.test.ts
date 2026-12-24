import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parseCliArgs } from '../src/cli/args';
import { sessionsCommand } from '../src/cli/sessions';
import { DEFAULTS } from '../src/config';
import { type Input, queueToSave } from '../src/engine/input';
import * as store from '../src/store/db';

const DAY = 86_400_000;

const saveQueue = (id: string, queued: string | null) =>
  store.changeQueue(store.loadSessionById(id)?.uid ?? '', () => queued);

/** Saves a conversation last used `days` days ago, with these messages still waiting behind its turn. */
function save(id: string, days: number, ...waiting: Input[]) {
  store.saveSession({ id, mode: 'chat', model: 'm', cwd: '/x', title: id }, [{ role: 'user', content: id }]);
  saveQueue(id, queueToSave(waiting));
  store
    .getDb()
    .prepare('UPDATE sessions SET updated = ? WHERE id = ?')
    .run(Date.now() - days * DAY, id);
}

/** What `quail sessions …` prints. */
async function printed(...words: string[]): Promise<string> {
  let out = '';
  const log = vi.spyOn(console, 'log').mockImplementation((s = '') => void (out += `${s}\n`));
  try {
    await sessionsCommand(DEFAULTS, parseCliArgs(['sessions', ...words]));
  } finally {
    log.mockRestore();
  }
  return out;
}

beforeEach(() => void store.getDb().exec('DELETE FROM sessions'));

describe('deleting a conversation in which messages still wait (#514)', () => {
  it('rm prints the message, which nothing else has now', async () => {
    save('aaaa1111-1', 0, { text: 'Also run the linter.' });
    expect(await printed('rm', 'aaaa')).toBe(
      'Deleted 1 session.\n1 message was still waiting there, not sent: Also run the linter.\n',
    );
  });

  it('rm prints every message whole, in order, and none of a conversation that stays', async () => {
    const long = `Look at this log:\n${'x'.repeat(5000)}`;
    save('aaaa1111-1', 0, { text: 'first' }, { text: long });
    save('bbbb1111-1', 0, { text: 'third' });
    save('cccc1111-1', 0, { text: 'stays' });
    expect(await printed('rm', 'aaaa', 'bbbb')).toBe(
      `Deleted 2 sessions.\n3 messages were still waiting there, not sent:\nfirst\n${long}\nthird\n`,
    );
  });

  it('rm prints it though it then fails for an id it did not find, and does not exit before a pipe has it all', async () => {
    save('aaaa1111-1', 0, { text: 'Also run the linter.' });
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const exit = vi.spyOn(process, 'exit').mockReturnValue(undefined as never);
    const before = process.exitCode;
    try {
      expect(await printed('rm', 'aaaa', 'dddd')).toContain('not sent: Also run the linter.');
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining('No session matches dddd.'));
      expect(process.exitCode).toBe(1);
      expect(exit).not.toHaveBeenCalled();
    } finally {
      process.exitCode = before;
      stderr.mockRestore();
      exit.mockRestore();
    }
  });

  it('prune prints them too, but not those of a conversation it keeps', async () => {
    save('aaaa1111-1', 40, { text: 'old words' });
    save('bbbb1111-1', 40, { text: 'pinned words' });
    store.getDb().prepare("UPDATE sessions SET pinned_at = 1 WHERE id = 'bbbb1111-1'").run();
    save('cccc1111-1', 1, { text: 'new words' });
    expect(await printed('prune', '30')).toBe(
      'Deleted 1 session older than 30 days. Kept 1 pinned session that old: unpin it to let prune delete it.\n' +
        '1 message was still waiting there, not sent: old words\n',
    );
  });

  it('shows a slash command as it was typed, says how many images went with a message, and drops control codes', async () => {
    save(
      'aaaa1111-1',
      0,
      { text: 'Review the diff as a strict reviewer would …', line: '/review staged' },
      { text: 'What is this?', images: ['aGk='] },
      { text: '', images: ['aGk=', 'aGk='] },
      { text: 'red \u001b[31mtext' },
    );
    expect(await printed('rm', 'aaaa')).toBe(
      'Deleted 1 session.\n4 messages were still waiting there, not sent:\n' +
        '/review staged\nWhat is this? (with 1 image)\n(2 images)\nred [31mtext\n',
    );
  });

  it('says nothing more when no message waits or none can be read', async () => {
    save('aaaa1111-1', 40);
    save('bbbb1111-1', 40);
    saveQueue('bbbb1111-1', '[{"text":');
    expect(await printed('rm', 'aaaa')).toBe('Deleted 1 session.\n');
    expect(await printed('prune', '30')).toBe('Deleted 1 session older than 30 days.\n');
  });
});
