import { describe, expect, it, vi } from 'vitest';
import { sessionsCommand } from '../src/cli/sessions';
import { DEFAULTS } from '../src/config';
import * as store from '../src/store/db';

async function run(rest: string[]): Promise<string> {
  const lines: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((s = '') => void lines.push(String(s)));
  await sessionsCommand(DEFAULTS, {
    sub: 'sessions',
    rest,
    positionals: [],
    words: [],
    values: {},
    worktreeName: undefined,
  });
  log.mockRestore();
  return lines.join('\n');
}

describe('quail sessions search <number>', () => {
  for (const [id, text] of [
    ['aaaaaaaa-1', 'why does the server answer 404 error'],
    ['bbbbbbbb-2', 'a recipe for soup'],
    ['cccccccc-3', 'another soup recipe'],
  ])
    store.saveSession({ id, mode: 'chat', model: 'm', cwd: '/x', title: text }, [{ role: 'user', content: text }]);

  it('searches for the number instead of listing everything', async () => {
    const out = await run(['search', '404']);
    expect(out).toContain('aaaaaaaa');
    expect(out).not.toContain('bbbbbbbb');
  });

  it('searches for a number followed by more words', async () => {
    const out = await run(['search', '404', 'error']);
    expect(out).toContain('aaaaaaaa');
    expect(out).not.toContain('bbbbbbbb');
  });

  it('still limits the list with a bare number or list <n>', async () => {
    for (const rest of [['1'], ['list', '1']]) {
      const out = await run(rest);
      expect(out).toContain('1 of 3');
    }
  });

  it('list <words> still searches', async () => {
    const out = await run(['list', 'soup']);
    expect(out).toContain('bbbbbbbb');
    expect(out).not.toContain('aaaaaaaa');
  });
});
