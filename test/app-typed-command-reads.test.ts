import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { EgressGuard } from '../src/agent/egress';
import { loadSessionById, saveSession } from '../src/store/db';
import { FakeOllama } from './fake-ollama';
import { fullscreenApp, until } from './fullscreen-app';
import { realTempDir, tempDir } from './helpers';
import { WAITS_FOR_GATE } from './shell-gate';

// What a command typed after `!` in the terminal app read counts for the conversation, also when the command removed the
// file (#550). The project is a temp folder and its secret is made up.
const fake = new FakeOllama();
beforeAll(async () => {
  await fake.start();
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await fake.close();
});
beforeEach(() => {
  fake.reset();
  const dir = tempDir('typed-command');
  vi.stubEnv('QUAIL_CONFIG_DIR', dir);
  vi.stubEnv('QUAIL_DATA_DIR', dir);
  vi.stubEnv('QUAIL_DB', `${dir}/t.db`);
});

it.each([
  ['at first', undefined],
  ['after a page where the owner may be signed in', 'shop.test'],
])(
  'counts an environment file that the command printed and then moved away, %s',
  { timeout: 30_000 },
  async (_, site) => {
    const project = realTempDir('typed-command-project');
    writeFileSync(join(project, '.env'), 'API_KEY=invented\n');
    const a = await fullscreenApp(fake, { columns: 100, rows: 30 });
    try {
      a.session.cwd = project;
      if (site) a.session.egress.readPage(site);
      await a.press('!f=$(echo .env); cat $f; mv $f b.txt\r');
      await until(() => a.has('added to context'), 'the command to run');
      expect(existsSync(join(project, '.env'))).toBe(false);
      await until(() => a.session.egress.secret !== undefined, 'the output to be judged');
      expect(a.session.egress.taint).toMatch(/reads \.env \(an environment file\)/);
      // The output isn't judged again: what was saved with the conversation says it, whatever is left of its messages.
      const saved = loadSessionById(a.session.id);
      expect(saved?.egress).toMatch(/reads \.env/);
      for (const messages of [saved?.messages ?? [], []]) {
        const reopened = new EgressGuard();
        reopened.resume(messages, { cwd: project, tools: [], saved: saved?.egress });
        expect(reopened.taint).toMatch(/reads \.env/);
      }
    } finally {
      a.stop();
    }
  },
);

it.each([
  ['nothing secret', 'echo printed', /^$/],
  ['an environment file', 'echo printed; f=$(echo .env); cat $f', /reads \.env/],
])('saves the output at once, before it is known to show %s', { timeout: 30_000 }, async (_, command, result) => {
  const project = realTempDir('typed-command-project');
  writeFileSync(join(project, '.env'), 'API_KEY=invented\n');
  const a = await fullscreenApp(fake, { columns: 100, rows: 30 });
  try {
    const s = a.session;
    s.cwd = project;
    const saves: ReturnType<typeof loadSessionById>[] = [];
    const save = s.save.bind(s);
    s.save = () => {
      save();
      saves.push(loadSessionById(s.id));
    };
    await a.press(`!${command}\r`);
    await until(() => saves.length > 1, 'both saves');
    expect(saves[0]?.messages.at(-1)?.content).toContain('printed');
    // Whose words a command prints nobody knows (labels.ts), and that is saved with them.
    expect(JSON.parse(saves[0]?.label ?? '')).toEqual({ writers: ['quail', 'unknown'], holds: { other: [] } });
    // Closed at this moment, the conversation counts as one that read a secret: nobody has looked yet.
    const reopened = new EgressGuard();
    reopened.resume([], { cwd: project, tools: [], saved: saves[0]?.egress });
    expect(reopened.taint).toMatch(/not checked/);
    expect(saves.at(-1)?.egress).toMatch(result);
    expect(s.egress.taint ?? '').toMatch(result);
  } finally {
    a.stop();
  }
});

it('says that it went on as a second copy, also in a conversation that had read a secret', {
  timeout: 30_000,
}, async () => {
  const project = realTempDir('typed-command-project');
  const a = await fullscreenApp(fake, { columns: 100, rows: 30 });
  try {
    const s = a.session;
    s.cwd = project;
    await a.press('!echo printed\r');
    await until(() => loadSessionById(s.id)?.egress === '', 'the first command to be saved');
    // Its output needs no look then, so there is one save.
    s.egress.note('read .env');
    await a.press(`!${WAITS_FOR_GATE}\r`);
    await until(() => existsSync(join(project, 'started')), 'the command to run');
    const row = loadSessionById(s.id);
    if (!row) throw new Error('not saved');
    saveSession(row, [...row.messages, { role: 'user', content: 'elsewhere' }]);
    writeFileSync(join(project, 'gate'), '');
    await until(() => a.has('also went on in another window'), 'the notice');
    expect(loadSessionById(s.savedId ?? '')?.egress).toBe('read .env');
  } finally {
    writeFileSync(join(project, 'gate'), '');
    a.stop();
  }
});
