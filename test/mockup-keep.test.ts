import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { SessionHub } from '../src/engine/hub';
import type { Frame } from '../src/engine/protocol/frames';
import { defaultKeepPath } from '../src/mockup/store';
import { MOCKUP_TOOL } from '../src/tools/mockup';
import { FakeMockupPane } from './fake-mockup-pane';
import { FakeOllama, type FakeRequest } from './fake-ollama';

type ReplyFrame = Extract<Frame, { kind: 'reply' }>;
type EventFrame = Extract<Frame, { kind: 'event' }>;

const fake = new FakeOllama();
const temp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));
let hub: SessionHub | undefined;
let project = '';
let nextRequest = 0;

beforeAll(() => fake.start());
afterAll(() => fake.close());
beforeEach(() => {
  fake.reset();
  vi.stubEnv('QUAIL_CONFIG_DIR', temp('quail-mockkeep-config-'));
  const data = temp('quail-mockkeep-data-');
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  project = temp('quail-mockkeep-proj-');
});
afterEach(async () => {
  await hub?.closeAll();
  hub = undefined;
  vi.unstubAllEnvs();
});

function config(permissions: Partial<Config['permissions']> = {}): Config {
  return {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    escalateAfter: 0,
    memory: { capture: 'off', remote: '' },
    checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false },
    models: { ...DEFAULTS.models, code: 'small', chat: 'small', ask: 'small', fast: 'small', agent: 'small' },
    permissions: { ...DEFAULTS.permissions, ...permissions },
  };
}

/** The owner's own client, which opens the conversation and starts turns. */
function owner(h: SessionHub) {
  const frames: Frame[] = [];
  const conn = h.attach({ send: (f) => frames.push(f) });
  async function result(method: string, params: Record<string, unknown>) {
    nextRequest += 1;
    const requestId = `o${nextRequest}`;
    await conn.handle({ kind: 'request', requestId, method, params } as Extract<Frame, { kind: 'request' }>);
    const reply = frames.find((f): f is ReplyFrame => f.kind === 'reply' && f.requestId === requestId);
    if (!reply?.ok) throw new Error(`${method}: ${JSON.stringify(reply)}`);
    return reply.result;
  }
  const events = () => frames.filter((f): f is EventFrame => f.kind === 'event');
  return { frames, result, events };
}

async function waitFor<T>(pick: () => T | undefined | false, what: string): Promise<T> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const found = pick();
    if (found !== undefined && found !== false) return found;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

const show = (name: string, html: string) => ({
  tool_calls: [{ function: { name: MOCKUP_TOOL, arguments: { action: 'show', name, html } } }],
});

async function turn(me: ReturnType<typeof owner>, sessionId: string, text: string, ...steps: object[]) {
  fake.script = [...steps, { content: 'ok' }];
  const before = me.events().length;
  await me.result('turn.submit', { sessionId, text });
  await waitFor(
    () =>
      me
        .events()
        .slice(before)
        .some((f) => f.controller?.kind === 'turn.ended'),
    'the turn to end',
  );
}

const lastUser = (r: FakeRequest | undefined) => r?.messages.filter((m) => m.role === 'user').at(-1)?.content ?? '';

const PAGE_A = '<button>A</button>';
const PAGE_B = '<b>B</b>';

/** A conversation where the model has shown versions A and B of `name`, followed by a fake pane. */
async function withMockups(o: { cfg?: Config; mode?: 'chat' | 'code'; name?: string; cwd?: string } = {}) {
  const cwd = o.cwd ?? project;
  hub = new SessionHub({ config: o.cfg ?? config(), roots: [cwd] });
  const me = owner(hub);
  const sessionId = (await me.result('session.open', { cwd, mode: o.mode ?? 'chat' })).sessionId as string;
  const pane = new FakeMockupPane(hub);
  await pane.attach(sessionId);
  const name = o.name ?? 'login form';
  await turn(me, sessionId, 'two versions', show(name, PAGE_A), show(name, PAGE_B));
  const keep = (path: string, extra: Record<string, unknown> = {}) =>
    pane.mockup('mockup.keep', { set: name, letter: 'B', path, ...extra });
  return { me, pane, sessionId, keep, h: hub };
}

const refusal = (reply: ReplyFrame) => (reply.ok ? undefined : reply.error);

describe('Keep', () => {
  it('keeps login form B at mockups/login-form-b.html, creating the folder, and /undo removes it', async () => {
    const { me, sessionId, keep } = await withMockups();
    const reply = await keep('mockups/login-form-b.html');
    expect(reply.ok && reply.result).toEqual({ kept: true, path: 'mockups/login-form-b.html' });
    const file = join(project, 'mockups', 'login-form-b.html');
    expect(readFileSync(file, 'utf8')).toBe(PAGE_B);

    await me.result('command.invoke', { sessionId, line: '/undo' });
    await waitFor(() => !existsSync(file), 'the kept file to go');
  });

  it('the next <context> says the user kept login form B, with the path quoted, once', async () => {
    const { me, sessionId, keep } = await withMockups();
    expect((await keep('mockups/login-form-b.html')).ok).toBe(true);
    await turn(me, sessionId, 'thanks');
    expect(lastUser(fake.requests.at(-1))).toContain('The user kept login form B as "mockups/login-form-b.html"');
    await turn(me, sessionId, 'and again');
    expect(lastUser(fake.requests.at(-1))).not.toContain('The user kept');
  });

  it('refuses ../x.html and an absolute path outside the folder, writing nothing', async () => {
    const { keep } = await withMockups();
    const elsewhere = temp('quail-mockkeep-elsewhere-');
    for (const path of ['../x.html', join(elsewhere, 'x.html')]) {
      const error = refusal(await keep(path));
      expect(error?.code, path).toBe('invalid');
      expect(error?.message, path).toMatch(
        /^Keep saves only inside this conversation's folder: .*Choose another path\.$/,
      );
    }
    expect(existsSync(join(project, '..', 'x.html'))).toBe(false);
    expect(existsSync(join(elsewhere, 'x.html'))).toBe(false);
  });

  it('refuses mockups/a.html when mockups is a symlink to another folder, or a.html a symlink out', async () => {
    const { keep } = await withMockups();
    const elsewhere = temp('quail-mockkeep-elsewhere-');
    symlinkSync(elsewhere, join(project, 'mockups'));
    expect(refusal(await keep('mockups/a.html'))?.code).toBe('invalid');
    expect(existsSync(join(elsewhere, 'a.html'))).toBe(false);

    const outside = join(elsewhere, 'out.html');
    writeFileSync(outside, 'theirs');
    mkdirSync(join(project, 'pages'));
    symlinkSync(outside, join(project, 'pages', 'b.html'));
    expect(refusal(await keep('pages/b.html', { overwrite: true }))?.code).toBe('invalid');
    expect(readFileSync(outside, 'utf8')).toBe('theirs');
  });

  it('refuses .git/hooks/pre-commit, .envrc, .quail/ and .huſky/, saying why without calling them outside', async () => {
    const { keep } = await withMockups();
    mkdirSync(join(project, '.git', 'hooks'), { recursive: true });
    mkdirSync(join(project, '.husky'));
    for (const path of [
      '.git/hooks/pre-commit',
      '.GIT/hooks/x',
      '.envrc',
      '.quail/commands/x.md',
      '.huſky/pre-commit',
    ]) {
      const error = refusal(await keep(path));
      expect(error?.code, path).toBe('invalid');
      expect(error?.message, path).toMatch(/^Keep won't save there: .*Choose another path\.$/);
      expect(existsSync(join(project, path)), path).toBe(false);
    }
    expect(existsSync(join(project, '.husky', 'pre-commit'))).toBe(false);
  });

  it('in a chat in the home folder refuses dot folders, Library, bin and secret places', async () => {
    const home = realpathSync(homedir());
    const { keep } = await withMockups({ cwd: home });
    for (const path of [
      'Library/LaunchAgents/x.plist',
      'Library/Application Support/x.html',
      '.gitconfig',
      '.config/git/config',
      '.local/bin/x',
      'bin/x',
    ]) {
      const error = refusal(await keep(path));
      expect(error?.message, path).toMatch(/^Keep won't save there: /);
      expect(existsSync(join(home, path)), path).toBe(false);
    }
    const secret = refusal(await keep('~/.ssh/b.html'));
    expect(secret?.message).toMatch(/^Keep won't save there: .*SSH keys/);
    expect((await keep('notes/b.html')).ok).toBe(true);
    expect(readFileSync(join(home, 'notes', 'b.html'), 'utf8')).toBe(PAGE_B);
  });

  it('refuses a fifo in the way, without waiting on it', async () => {
    const { keep } = await withMockups();
    execFileSync('mkfifo', [join(project, 'pipe.html')]);
    const error = refusal(await keep('pipe.html', { overwrite: true }));
    expect(error?.message).toBe("pipe.html isn't a regular file. Choose another path.");
  });

  it('writes through an in-project symlink to its real target, and /undo removes it there', async () => {
    const { me, sessionId, keep } = await withMockups();
    mkdirSync(join(project, 'site'));
    symlinkSync(join(project, 'site'), join(project, 'link'));
    const reply = await keep('link/b.html');
    expect(reply.ok && reply.result).toEqual({ kept: true, path: 'link/b.html' });
    const real = join(project, 'site', 'b.html');
    expect(readFileSync(real, 'utf8')).toBe(PAGE_B);
    await me.result('command.invoke', { sessionId, line: '/undo' });
    await waitFor(() => !existsSync(real), 'the kept file to go');
  });

  it('refuses a path a deny rule on write_file covers', async () => {
    const { keep } = await withMockups({ cfg: config({ deny: ['write_file(mockups/**)'] }) });
    const error = refusal(await keep('mockups/login-form-b.html'));
    expect(error).toEqual({
      code: 'invalid',
      message: 'A deny rule in your permissions covers mockups/login-form-b.html. Choose another path.',
    });
    expect(existsSync(join(project, 'mockups'))).toBe(false);
  });

  it("an ask rule on write_file does not stop the owner's Keep", async () => {
    const { keep } = await withMockups({ cfg: config({ ask: ['write_file(**)'] }) });
    const reply = await keep('kept.html');
    expect(reply.ok).toBe(true);
    expect(readFileSync(join(project, 'kept.html'), 'utf8')).toBe(PAGE_B);
  });

  it('refuses a directory', async () => {
    const { keep } = await withMockups();
    mkdirSync(join(project, 'mockups', 'dir'), { recursive: true });
    const error = refusal(await keep('mockups/dir', { overwrite: true }));
    expect(error).toEqual({ code: 'invalid', message: 'mockups/dir is a folder. Choose a file name.' });
  });

  it('answers exists for an existing file and leaves it; with overwrite it replaces it and /undo restores it', async () => {
    const { me, sessionId, keep } = await withMockups();
    const file = join(project, 'page.html');
    writeFileSync(file, 'mine');
    const first = await keep('page.html');
    expect(first.ok && first.result).toEqual({ exists: true, path: 'page.html' });
    expect(readFileSync(file, 'utf8')).toBe('mine');

    await turn(me, sessionId, 'hm');
    expect(lastUser(fake.requests.at(-1))).not.toContain('The user kept');

    const second = await keep('page.html', { overwrite: true });
    expect(second.ok && second.result).toEqual({ kept: true, path: 'page.html' });
    expect(readFileSync(file, 'utf8')).toBe(PAGE_B);

    await me.result('command.invoke', { sessionId, line: '/undo' });
    await waitFor(() => readFileSync(file, 'utf8') === 'mine', 'the old page to come back');
  });

  it.each([
    ['changed', (file: string) => writeFileSync(file, 'mine, saved since'), 'mine, saved since'],
    ['deleted', (file: string) => unlinkSync(file), undefined],
  ])('writes nothing over a file that was %s after it asked, and asks again (#540)', async (how, meanwhile, left) => {
    const { keep } = await withMockups();
    const file = join(project, 'page.html');
    const now = () => (existsSync(file) ? readFileSync(file, 'utf8') : undefined);
    writeFileSync(file, 'mine');
    await keep('page.html');
    meanwhile(file);
    const error = refusal(await keep('page.html', { overwrite: true }));
    expect(error?.message).toBe(
      `page.html was ${how} after quail asked about it, so nothing was saved. Press Save to try again.`,
    );
    expect(now()).toBe(left);

    const again = await keep('page.html');
    expect(again.ok && again.result).toMatchObject(left === undefined ? { kept: true } : { exists: true });
    await keep('page.html', { overwrite: true });
    expect(now()).toBe(PAGE_B);
  });

  it('asks before it replaces a file it has not asked about, whatever the pane says', async () => {
    const { keep } = await withMockups();
    writeFileSync(join(project, 'page.html'), 'mine');
    const reply = await keep('page.html', { overwrite: true });
    expect(reply.ok && reply.result).toEqual({ exists: true, path: 'page.html' });
    expect(readFileSync(join(project, 'page.html'), 'utf8')).toBe('mine');
  });

  it('refuses an empty path, a NUL and a path of 501 characters', async () => {
    const { keep } = await withMockups();
    expect(refusal(await keep(''))?.code).toBe('invalid');
    expect(refusal(await keep(`${'a'.repeat(496)}.html`))?.code).toBe('invalid');
    const nul = refusal(await keep('a\u0000.html'));
    expect(nul).toEqual({
      code: 'invalid',
      message: "A file name can't contain a NUL character. Choose another path.",
    });
    expect(existsSync(join(project, 'a'))).toBe(false);
  });

  it("in code mode keeps into the session's working folder too", async () => {
    const { keep } = await withMockups({ mode: 'code' });
    expect((await keep('mockups/b.html')).ok).toBe(true);
    expect(readFileSync(join(project, 'mockups', 'b.html'), 'utf8')).toBe(PAGE_B);
  });

  it('a keep for an unknown set or letter is notFound and writes nothing', async () => {
    const { pane } = await withMockups();
    const unknownSet = await pane.mockup('mockup.keep', { set: 'signup', letter: 'A', path: 'a.html' });
    const unknownLetter = await pane.mockup('mockup.keep', { set: 'login form', letter: 'C', path: 'c.html' });
    expect(refusal(unknownSet)?.code).toBe('notFound');
    expect(refusal(unknownLetter)?.code).toBe('notFound');
    expect(existsSync(join(project, 'a.html'))).toBe(false);
    expect(existsSync(join(project, 'c.html'))).toBe(false);
  });

  it("a client following another session can't keep", async () => {
    const { me, sessionId, h } = await withMockups();
    const other = (await me.result('session.open', { cwd: project, mode: 'chat' })).sessionId as string;
    const elsewhere = new FakeMockupPane(h);
    await elsewhere.attach(other);
    const reply = await elsewhere.call('mockup.keep', { sessionId, set: 'login form', letter: 'B', path: 'x.html' });
    expect(refusal(reply)?.code).toBe('notFound');
    expect(existsSync(join(project, 'x.html'))).toBe(false);
  });

  it('a set name with odd characters is kept under its safe default name', async () => {
    const { pane } = await withMockups({ name: 'Résumé / Card!' });
    const path = defaultKeepPath('Résumé / Card!', 'A');
    expect(path).toBe('mockups/resume-card-a.html');
    const reply = await pane.mockup('mockup.keep', { set: 'Résumé / Card!', letter: 'A', path });
    expect(reply.ok && reply.result).toEqual({ kept: true, path: 'mockups/resume-card-a.html' });
    expect(readFileSync(join(project, 'mockups', 'resume-card-a.html'), 'utf8')).toBe(PAGE_A);
  });
});
