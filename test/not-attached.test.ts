import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement } from 'react';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Draft, prepareMessage, type Sender } from '../src/agent/ready';
import { type Config, DEFAULTS } from '../src/config';
import { savedConversation } from '../src/interaction/lifecycle';
import { untypedBlock } from '../src/interaction/pipedtext';
import { createSession } from '../src/modes';
import { loadSessionById } from '../src/store/db';
import { App } from '../src/ui/app';
import { FakeOllama } from './fake-ollama';
import { tempDir, watchWrites } from './helpers';

/**
 * What a message names and quail leaves out (a file that isn't there, one too large, a picture it can't convert) was
 * told only to the model, in the message; the owner saw nothing and thought it had been read (#484).
 */
const TERMINAL: Sender = { barePaths: true };
const own = (text: string): Draft => ({ text, own: {} });

describe('what the owner is told of the files a message names', () => {
  const reader = (cwd: string, deny: string[] = []) => ({ cwd, rules: { allow: [], ask: [], deny } });
  function project() {
    const cwd = tempDir('not-attached');
    writeFileSync(join(cwd, 'notes.md'), 'NOTES');
    writeFileSync(join(cwd, 'data.bin'), Buffer.from([0, 1, 2]));
    writeFileSync(join(cwd, 'shot.png'), Buffer.from('not a picture'));
    return cwd;
  }

  it('is nothing when all of them were attached, or none was named', () => {
    const cwd = project();
    for (const text of ['hello', 'see @notes.md', 'thanks @alice', 'draw logo.png']) {
      expect(prepareMessage(own(text), reader(cwd), TERMINAL)).not.toHaveProperty('notAttached');
    }
  });

  it('is each one that was left out and why, once, and the model reads what it always has', () => {
    const cwd = project();
    const r = prepareMessage(
      own('compare @notes.md, @data.bin, @gone.md, @gone.md and shot.png'),
      reader(cwd),
      TERMINAL,
    );
    expect(r.notAttached).toBe(
      "Not attached: data.bin (it is a binary file, not text), gone.md (not found in the project), shot.png (models read PNG, JPEG, GIF and WebP images, and quail couldn't convert this one)",
    );
    expect(r.text).toContain('<skipped path="gone.md">not found in the project</skipped>');
    // A page's `@` picture that isn't there is looked for as a file and as a picture: that is still one file.
    const { notAttached } = prepareMessage(own('see @gone.png'), reader(cwd), {});
    expect(notAttached).toBe('Not attached: gone.png (not found in the project)');
    const denied = prepareMessage(own('see @notes.md'), reader(cwd, ['read_file(notes.md)']), TERMINAL);
    expect(denied.notAttached).toBe('Not attached: notes.md (a deny rule in your permissions covers it)');
  });

  it('is one entry and one note for a file that is not there, however it is written', () => {
    const cwd = project();
    for (const sender of [TERMINAL, {}]) {
      for (const text of [`see @${join(cwd, 'gone.png')}`, `see @${join(cwd, 'gone.md')} and @gone.md, @./gone.md`]) {
        const r = prepareMessage(own(text), reader(cwd), sender);
        expect(r.notAttached).toMatch(/^Not attached: \S+\/gone\.(png|md) \(not found in the project\)$/);
        expect(r.text.match(/<skipped /g)).toHaveLength(1);
      }
    }
  });

  // Root reads everything, so there is nothing to refuse it.
  it.skipIf(process.getuid?.() === 0)(
    'is a picture quail has no permission to read, named with an @ or without',
    () => {
      const cwd = project();
      chmodSync(join(cwd, 'shot.png'), 0);
      mkdirSync(join(cwd, 'locked'));
      writeFileSync(join(cwd, 'locked', 'in.png'), 'x');
      chmodSync(join(cwd, 'locked'), 0);
      try {
        for (const path of ['shot.png', 'locked/in.png']) {
          const said = `Not attached: ${path} (couldn't read it (EACCES))`;
          for (const [text, sender] of [
            [`look at ${path}`, TERMINAL],
            [`look at @${path}`, TERMINAL],
            [`look at @${path}`, {}],
          ] as const) {
            const r = prepareMessage(own(text), reader(cwd), sender);
            expect(r.notAttached).toBe(said);
            expect(r.text.match(/<skipped /g)).toHaveLength(1);
          }
        }
      } finally {
        chmodSync(join(cwd, 'locked'), 0o700);
      }
    },
  );

  it('is the same for a sender held to its folders whether or not there is a file outside them', () => {
    const cwd = realpathSync(project());
    const outside = realpathSync(tempDir('outside'));
    for (const name of ['here.txt', 'here.png']) writeFileSync(join(outside, name), 'x');
    mkdirSync(join(outside, 'here'));
    symlinkSync(join(outside, 'here.loop'), join(outside, 'here.loop'));
    symlinkSync(join(outside, 'here.txt'), join(cwd, 'here.link'));
    symlinkSync(join(outside, 'gone.txt'), join(cwd, 'gone.link'));
    const sender = { mentionRoots: [cwd] };
    const told = (text: string) => prepareMessage(own(text), reader(cwd), sender);
    const out = `@${outside}/`;
    for (const mention of ['here.txt', 'here.png', 'here.txt:2', 'here', 'here.loop', 'here.txt/more.md']
      .map((name) => out + name)
      .concat('@here.link', `@../${basename(outside)}/here.txt`)) {
      const there = told(`read ${mention}`);
      const missing = told(`read ${mention.replaceAll('here', 'gone')}`);
      expect(there.notAttached).toMatch(/^Not attached: \S+ \(it is outside the folders quail may use here\)$/);
      expect(missing.notAttached?.replaceAll('gone', 'here')).toBe(there.notAttached);
      expect(missing.text.replaceAll('gone', 'here')).toBe(there.text);
    }
    // Inside them it still says what it finds.
    expect(told('read @gone.md').notAttached).toBe('Not attached: gone.md (not found in the project)');
  });

  it('tells such a sender nothing either about a name it writes into piped text', () => {
    const cwd = realpathSync(project());
    const outside = realpathSync(tempDir('outside'));
    writeFileSync(join(outside, 'here'), 'x'); // without a dot: a name that isn't there is passed over
    writeFileSync(join(outside, 'here.md'), 'x');
    const told = (name: string) =>
      prepareMessage(own(`what is it?${untypedBlock(`see @${name}`)}`), reader(cwd), { mentionRoots: [cwd] });
    for (const name of [`${outside}/here`, `${outside}/here.md`, `../${basename(outside)}/here`]) {
      const there = told(name);
      const missing = told(name.replace('here', 'gone'));
      expect(there.notAttached).toContain('(it is inside text that was piped in)');
      expect(missing.notAttached?.replace('gone', 'here')).toBe(there.notAttached);
      expect(missing.text.replaceAll('gone', 'here')).toBe(there.text);
    }
  });

  it('is decided by name for a path outside the folders, without looking at the disk', () => {
    const outside = realpathSync(tempDir('outside'));
    writeFileSync(join(outside, 'here.md'), 'x');
    const cwd = project(); // as a temp folder is written on macOS: through a link, /var for /private/var
    const sender = { mentionRoots: [realpathSync(cwd)] };
    const followed = vi.spyOn(realpathSync, 'native');
    try {
      const out = `${outside}/here.md`;
      prepareMessage(own(`see @${out}, @${out}:2, @${outside}/gone.png and @${cwd}/../x.md`), reader(cwd), sender);
      expect(followed).not.toHaveBeenCalled();
      // The conversation's own folder is still followed to where it really is.
      const inside = prepareMessage(own(`see @notes.md and @${realpathSync(cwd)}/notes.md`), reader(cwd), sender);
      expect(inside.notAttached).toBeUndefined();
      expect(followed).toHaveBeenCalled();
    } finally {
      followed.mockRestore();
    }
  });

  it('is that a path is outside the folders, also when it comes to lead there before it is read', () => {
    const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
    const outside = realpathSync(tempDir('outside'));
    writeFileSync(join(outside, 'notes.md'), 'SECRET');
    writeFileSync(join(outside, 'shot.png'), Buffer.from(PNG, 'base64'));
    writeFileSync(join(outside, 'secret-name.md'), 'x');
    for (const sender of [{}, TERMINAL]) {
      for (const [name, to] of [
        ['notes.md', 'notes.md'],
        ['notes.md', 'gone.md'],
        ['shot.png', 'shot.png'],
        ['shot.png', 'gone.png'],
        ['folder', '.'],
      ]) {
        const cwd = realpathSync(project());
        mkdirSync(join(cwd, 'folder'));
        const rules = {
          allow: [],
          ask: [],
          // Read after the look and before the file is, so the link is put there at that moment.
          get deny() {
            rmSync(join(cwd, name), { recursive: true, force: true });
            symlinkSync(join(outside, to), join(cwd, name));
            return [];
          },
        };
        const r = prepareMessage(own(`see @${name}`), { cwd, rules }, { ...sender, mentionRoots: [cwd] });
        expect(r.text).not.toMatch(/SECRET|secret-name/);
        expect(r.images).toBeUndefined();
        expect(r.notAttached).toBe(`Not attached: ${name} (it is outside the folders quail may use here)`);
      }
    }
  });

  it('names five and counts the rest, since pasted code is full of what looks like a missing file', () => {
    const code = Array.from({ length: 12 }, (_, i) => `@app.route${i}`).join('\n');
    const { notAttached } = prepareMessage(own(code), reader(project()), TERMINAL);
    expect(notAttached).toMatch(/^Not attached: app\.route0 \(.*app\.route4 \(not found in the project\) and 7 more$/);
  });

  it('holds no control characters, which a pasted name could carry to the terminal', () => {
    const { notAttached } = prepareMessage(own('see @a\x1b]0;x\x07.md'), reader(project()), TERMINAL);
    expect(notAttached).toBe('Not attached: a]0;x.md (not found in the project)');
  });
});

describe('the terminal', { timeout: 30_000 }, () => {
  const fake = new FakeOllama();
  beforeAll(async () => {
    const data = mkdtempSync(join(tmpdir(), 'quail-not-attached-'));
    vi.stubEnv('QUAIL_DATA_DIR', data);
    vi.stubEnv('QUAIL_DB', join(data, 't.db'));
    await fake.start();
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await fake.close();
  });
  beforeEach(() => fake.reset());

  async function until(check: () => boolean, what: string) {
    const end = Date.now() + 10_000;
    while (!check()) {
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  /** The app in a project with a notes.md, and a way to type a line into it. */
  async function open() {
    const config: Config = {
      ...structuredClone(DEFAULTS),
      host: fake.host,
      grounding: 'off',
      checkpoints: false,
      memory: { ...DEFAULTS.memory, capture: 'off' },
      models: { ...DEFAULTS.models, chat: 'small', fast: 'small', heavy: 'small' },
    };
    const cwd = tempDir('not-attached-cwd');
    writeFileSync(join(cwd, 'notes.md'), 'NOTES');
    const session = createSession({ config, mode: 'chat', cwd, model: 'small' });
    const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
    Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin });
    const stdout = new PassThrough() as unknown as NodeJS.WriteStream;
    Object.assign(stdout, { columns: 160, rows: 40 });
    let last = '';
    watchWrites(stdout, (chunk) => {
      last = chunk.replace(/\x1b\[[0-9;]*m/g, '');
    });
    const app = render(createElement(App, { session, version: 'test', showBanner: false }), {
      stdin,
      stdout,
      debug: true,
      patchConsole: false,
      exitOnCtrlC: false,
    });
    const type = async (line: string) => {
      stdin.push(line);
      await until(() => last.includes(line), `"${line}" in the prompt box`);
      stdin.push('\r');
    };
    await until(() => last !== '', 'the first frame');
    return { app, type, session, screen: () => last };
  }

  it('says under the message which file was not attached, and asks the model all the same', async () => {
    const { app, type, screen } = await open();
    fake.script = [{ content: 'Only the notes.' }, { content: 'Still only the notes.' }];
    await type('compare @notes.md with @gone.md');
    await until(() => screen().includes('Only the notes.'), 'the answer');
    const said = 'Not attached: gone.md (not found in the project)';
    expect(screen()).toContain(said);
    expect(screen().indexOf(said)).toBeGreaterThan(screen().indexOf('compare @notes.md with @gone.md'));
    expect(fake.requests).toHaveLength(1);
    // Sent again, it is read again, and still isn't there.
    await type('/retry');
    await until(() => screen().includes('Still only the notes.'), 'the second answer');
    expect(screen()).toContain(said);
    app.unmount();
  });

  it('says so under the message too when another window had gone on with the conversation', async () => {
    const { app, type, screen, session } = await open();
    fake.script = [{ content: 'Hello.' }, { content: 'Only the notes.' }];
    await type('hi there');
    await until(() => loadSessionById(session.id)?.messages.length === 2, 'the first answer');
    const { config, cwd } = session;
    const saved = savedConversation(loadSessionById(session.id));
    const other = createSession({ config, mode: 'chat', cwd, model: 'small', ...saved });
    other.conversation.apply({
      kind: 'append',
      messages: [
        { role: 'user', kind: 'owner', content: 'said elsewhere' },
        { role: 'assistant', content: 'Answered elsewhere.' },
      ],
    });
    other.save();
    await type('compare @notes.md with @gone.md');
    await until(() => screen().includes('Only the notes.'), 'the answer');
    const shown = ['Answered elsewhere.', 'compare @notes.md with @gone.md', 'Not attached: gone.md'];
    const places = shown.map((text) => screen().indexOf(text));
    expect(places).not.toContain(-1);
    expect(places).toEqual([...places].sort((a, b) => a - b));
    expect(screen().split('Not attached: gone.md')).toHaveLength(2);
    app.unmount();
  });

  it('says so at once for a message that waits its turn', async () => {
    const { app, type, screen } = await open();
    fake.responder = () => ({ hang: true });
    await type('plan my trip');
    await until(() => fake.requests.length > 0, 'the turn');
    await type('and read @later.md');
    await until(() => screen().includes('Not attached: later.md (not found in the project)'), 'the notice');
    expect(fake.requests).toHaveLength(1);
    app.unmount();
  });
});
