import { describe, expect, it, vi } from 'vitest';
import { sessionsCommand } from '../src/cli/sessions';
import { DEFAULTS } from '../src/config';
import * as store from '../src/store/db';

function run(rest: string[]): string {
  const lines: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((s = '') => void lines.push(String(s)));
  sessionsCommand(DEFAULTS, { sub: 'sessions', rest, positionals: [], words: [], values: {}, worktreeName: undefined });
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

  it('searches for the number instead of listing everything', () => {
    const out = run(['search', '404']);
    expect(out).toContain('aaaaaaaa');
    expect(out).not.toContain('bbbbbbbb');
  });

  it('searches for a number followed by more words', () => {
    const out = run(['search', '404', 'error']);
    expect(out).toContain('aaaaaaaa');
    expect(out).not.toContain('bbbbbbbb');
  });

  it('still limits the list with a bare number or list <n>', () => {
    for (const rest of [['1'], ['list', '1']]) {
      const out = run(rest);
      expect(out).toContain('1 of 3');
    }
  });

  it('list <words> still searches', () => {
    const out = run(['list', 'soup']);
    expect(out).toContain('bbbbbbbb');
    expect(out).not.toContain('aaaaaaaa');
  });
});
