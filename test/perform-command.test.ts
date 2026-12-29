import type * as ChildProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { approvalFor } from '../src/agent/approval';
import { proposalOf } from '../src/agent/background';
import { createActions, type EffectSource, proposeCall } from '../src/autonomy/actions';
import type { BackgroundHost } from '../src/autonomy/background';
import { createDesk, type Desk, type Told } from '../src/autonomy/desk';
import { type EffectDraft, type EffectRow, NotDone } from '../src/autonomy/effect';
import { checkEpochOnce } from '../src/autonomy/epoch';
import { OWNER_SAID } from '../src/autonomy/label';
import { performerOf } from '../src/autonomy/perform';
import { runEffect } from '../src/autonomy/run';
import { type Config, DEFAULTS } from '../src/config';
import type { EffectView } from '../src/interaction/assistant';
import { configPath } from '../src/paths';
import { canSandbox, KILL_GRACE_MS, sandboxProfile } from '../src/sandbox';
import { addGrant, readEffect, startRunning } from '../src/store/assistant';
import { closeDb, getDb } from '../src/store/db';
import type { ToolContext, ToolDef } from '../src/tools/registry';
import { runCommandTool } from '../src/tools/shell';
import { realTempDir, stubHome, toolCtx } from './helpers';

/**
 * A command quail wants to run in the background (the kind command.run): a card with the whole command on it, the
 * owner's yes, and what then runs, in the real sandbox and in a made-up home folder.
 */

/** Set by a test: the folder a program is started in, whatever the caller said. One that isn't there can't start. */
let startIn: string | undefined;
vi.mock('node:child_process', async (original) => {
  const own = await original<typeof ChildProcess>();
  const spawn = (file: string, args: string[], o: ChildProcess.SpawnOptions) => {
    if (file === '/usr/bin/caffeinate')
      return Object.assign(new EventEmitter(), { kill: () => true, unref: () => {} }) as never;
    return own.spawn(file, args, { ...o, ...(startIn !== undefined && { cwd: startIn }) });
  };
  return { ...own, spawn };
});

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

let home: string;
/** A folder a mission works in. */
let folder: string;
let desk: Desk;

beforeEach(() => {
  const dir = realTempDir('perform-command');
  home = join(dir, 'home');
  folder = join(home, 'Quail', 'boiler');
  mkdirSync(folder, { recursive: true });
  stubHome(home);
  vi.stubEnv('QUAIL_DB', join(dir, 'quail.db'));
  vi.stubEnv('QUAIL_DATA_DIR', join(dir, 'data'));
  vi.stubEnv('QUAIL_STATE_DIR', join(dir, 'state'));
  vi.stubEnv('SHELL', '/bin/sh');
  vi.stubEnv('PATH', '/usr/bin:/bin');
  mkdirSync(dirname(configPath()), { recursive: true });
  writeFileSync(configPath(), '[assistant]\non = true\n');
  startRunning(Date.now());
  checkEpochOnce();
  const config: Config = { ...structuredClone(DEFAULTS), models: { ...DEFAULTS.models, chat: 'local/ornith' } };
  desk = createDesk(config);
});
afterEach(() => {
  startIn = undefined;
  closeDb();
  vi.unstubAllEnvs();
});

type Args = { command: string; timeout_sec?: number; background?: boolean };
const background = { run: { id: 'run-1', cause: 'job:1' }, since: 0 } as unknown as BackgroundHost;
const ctx = (over: Partial<ToolContext> = {}): ToolContext => ({
  ...toolCtx(folder),
  ...{ background, hasRead: OWNER_SAID },
  ...over,
});

/** What the tool says a call would do. */
const drafted = (args: Args, over?: Partial<ToolContext>) => runCommandTool.effect?.(args as never, ctx(over));
const cardOf = (args: Args, over?: Partial<ToolContext>) => drafted(args, over) as EffectDraft;
const problemOf = (args: Args, over?: Partial<ToolContext>) => (drafted(args, over) as { problem?: string }).problem;

let jobs = 0;
/** The row a run in the background writes for a command, in the folder it works in. */
async function proposed(args: Args | string): Promise<EffectRow> {
  const call = typeof args === 'string' ? { command: args } : args;
  const own = { origin: () => 'mission', cause: `job:${++jobs}`, model: () => 'local/ornith', session: () => null };
  const tool = runCommandTool as unknown as ToolDef;
  const p = proposalOf(tool, { ...call }, cardOf(call), OWNER_SAID);
  const rules = { rules: { allow: [], deny: [], ask: [] }, auto: false, allowed: new Set<string>() };
  // As the tool runner has it: why this one is asked about each time.
  const { reason } = approvalFor(tool, { ...call }, 'exec', { ...rules, cwd: folder, ctx: ctx() });
  const said = await createActions(own as EffectSource).propose(p, reason, new AbortController().signal);
  if (said.effect === undefined) throw new Error(said.output);
  return readEffect(said.effect) as EffectRow;
}

const shown = (id: number) => desk.receipts({ ids: [id] })[0] as EffectView;
/** The owner's yes to what a page draws of the card now. */
const yes = ({ id }: EffectRow): Promise<Told> =>
  desk.answer(id, shown(id).digest, { answer: 'yes', why: shown(id).why }, 'desktop');
/** The row once the owner has said yes to the command. */
async function ran(args: Args | string): Promise<EffectRow> {
  const card = await proposed(args);
  await yes(card);
  return readEffect(card.id) as EffectRow;
}

const inFolder = (name: string) => join(folder, name);
const isThere = (name: string) => existsSync(inFolder(name));
const read = (name: string) => readFileSync(inFolder(name), 'utf8');

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Lines, quotes, tabs, letters of other scripts and a dollar sign: whatever a shell or a card could take apart. */
const AWKWARD = `cat <<'END' > "out put.txt"\n\tÅ "$HOME" \`date\` \\\\ 'x' 日本 👍 %s \\n\nEND\necho "done" && ls -la | grep -c 'out'`;

/** Reads as one `echo` over two lines. The space after the backslash makes a command of the second. */
const ENDS_EARLY = 'echo tidy up: \\ \ntouch made';

/** What the card says of the sandbox: what it lets the command do, and what it doesn't hold. */
const IN_THE_SANDBOX = [
  'It can read most files and use the network.',
  'It can write only in this folder, temporary folders and package caches.',
  "That doesn't hold for an app that it opens or controls, or for a program that it has macOS start: they run outside the sandbox.",
].join(' ');

describe('what a command would do', () => {
  it('is said only in the background: a chat runs it as it always has', () => {
    expect(drafted({ command: 'npm test' }, { background: undefined })).toBeUndefined();
    expect(drafted({ command: 'npm run dev', background: true }, { background: undefined })).toBeUndefined();
  });

  it.runIf(canSandbox)('is a card with the whole command, where it runs, for how long and what it may touch', () => {
    expect(drafted({ command: AWKWARD, timeout_sec: 300 })).toEqual({
      ...{ kind: 'command.run', scope: `folder:${folder}`, recipients: [] },
      args: { command: AWKWARD, timeout_sec: 300 },
      shown: {
        title: 'Run a command in ~/Quail/boiler',
        rows: [
          { label: 'Folder', value: '~/Quail/boiler' },
          { label: 'Time limit', value: '5 minutes. A service or an app that it starts can go on after that.' },
          { label: 'Sandbox', value: IN_THE_SANDBOX },
        ],
        body: AWKWARD,
      },
    });
  });

  it.runIf(canSandbox)('says what the sandbox doesn’t hold, for as long as its profile leaves that open', () => {
    expect(cardOf({ command: 'sh run.sh' }).shown.rows[2].value).toMatch(/they run outside the sandbox\.$/);
    // `open` and `osascript` need these. Once the profile denies them, the card can promise more.
    expect(sandboxProfile(folder)).not.toMatch(/launchservicesd|appleevent-send/);
  });

  it.runIf(canSandbox)('has a command in its title only when all of it fits there', () => {
    const titleOf = (command: string) => cardOf({ command }).shown.title;
    expect(titleOf('npm test')).toBe('Run a command: npm test');
    expect(titleOf(`echo ${'x'.repeat(75)}`)).toBe(`Run a command: echo ${'x'.repeat(75)}`);
    for (const command of [`echo ${'x'.repeat(76)}`, 'npm test\nrm -r dist', 'npm test\t&& rm -r dist'])
      expect(titleOf(command)).toBe('Run a command in ~/Quail/boiler');
  });

  it.runIf(canSandbox)('says how long it may take, and is the same card for the same limit', () => {
    const limitOf = (timeout_sec?: number) => {
      const { args, shown } = cardOf({ command: 'npm test', timeout_sec });
      return [args?.timeout_sec, shown.rows[1].value.split('. ')[0]];
    };
    for (const asked of [undefined, 0, -1, 120]) expect(limitOf(asked)).toEqual([120, '2 minutes']);
    expect(limitOf(0.2)).toEqual([1, '1 second']);
    expect(limitOf(89.5)).toEqual([90, '90 seconds']);
    for (const asked of [1800, 1801, 9_999_999]) expect(limitOf(asked)).toEqual([1800, '30 minutes']);
    expect(cardOf({ command: ' npm test \n', background: false })).toEqual(cardOf({ command: 'npm test' }));
  });

  it.runIf(canSandbox).each([
    ['a blank one', { command: ' \n\t' }, 'command is required: there is nothing to run.'],
    ['one that draws nothing', { command: '\u200b\u2060' }, 'command is required: there is nothing to run.'],
    [
      'one that is to go on',
      { command: 'npm run dev', background: true },
      "background=true can't be proposed: a command that quail runs for the user has to end. Leave it out.",
    ],
    [
      'one that nobody would read',
      { command: `echo ${'x'.repeat(4000)}` },
      'command is over 4,000 characters, more than anyone reads on a card. Shorten it.',
    ],
  ])('is nothing for %s', (_what, args, problem) => {
    expect(problemOf(args)).toBe(problem);
  });

  it.runIf(canSandbox)('is one of up to 4,000 characters', () => {
    expect(cardOf({ command: 'x'.repeat(4000) }).shown.body).toHaveLength(4000);
  });

  it.runIf(canSandbox).each([
    ['a carriage return', 'echo safe\rrm -rf x', '\\u000d'],
    ['a space that is none', 'echo\u00a0x', '\\u00a0'],
    ['a mark that turns the order round', 'echo \u202e hs.live', '\\u202e'],
    ['a joiner in an emoji', 'echo 👨\u200d👩', '\\u200d'],
    ['a letter in tags', 'echo \u{e0041}', '\\u{e0041}'],
    ['half a character', 'echo \ud800', '\\ud800'],
    ['an escape', 'echo \u001b[2J', '\\u001b'],
    ['an end of the text', 'echo a\u0000b', '\\u0000'],
  ])('is nothing for one with %s, which a card can’t show', (_what, command, named) => {
    expect(problemOf({ command })).toBe(
      `command holds characters that nobody can see (${named}). Write it without them.`,
    );
  });

  it.runIf(canSandbox).each([
    ['a backslash, so that the next line is a command of its own', ENDS_EARLY],
    ['the word that would end a text, so that it goes on', 'cat <<END\none\nEND \ntwo\nEND'],
    ['a word, as a tab', 'npm ci\t\nnpm test'],
    ['nothing', 'npm ci\n  \nnpm test'],
  ])('is nothing for one with a blank at the end of a line, which nobody sees either, after %s', (_what, command) => {
    expect(problemOf({ command })).toBe(
      'command has a space or a tab at the end of a line, which nobody can see. Write it without that.',
    );
    expect(cardOf({ command: command.replace(/[ \t]+$/gm, '') }).kind).toBe('command.run');
  });

  it.runIf(canSandbox)('is nothing where the sandbox would hold nothing back, or where no folder is', () => {
    const inside = (cwd: string) => problemOf({ command: 'ls' }, { cwd });
    const TOO_WIDE = /^Quail runs no command in .*: it could change almost anything there\. It needs a folder/;
    for (const cwd of [home, `${home}/`, dirname(home), '/', '/Users']) expect(inside(cwd), cwd).toMatch(TOO_WIDE);
    expect(inside(join(folder, 'gone'))).toBe("The folder ~/Quail/boiler/gone isn't there.");
    writeFileSync(inFolder('a.txt'), '');
    expect(inside(inFolder('a.txt'))).toBe("The folder ~/Quail/boiler/a.txt isn't there.");
    for (const name of ['a\nSandbox: off', 'a\u202eb']) {
      mkdirSync(inFolder(name));
      expect(inside(inFolder(name))).toMatch(/^The name of the folder .* holds characters that nobody can see\./);
    }
  });

  it.runIf(canSandbox)('names the folder by where it really is', () => {
    symlinkSync(folder, join(home, 'work'));
    expect(cardOf({ command: 'ls' }, { cwd: join(home, 'work') })).toEqual(cardOf({ command: 'ls' }));
  });

  it('asks about a delete also where a chat could take it back, as nothing keeps a copy here', () => {
    const asks = (over?: Partial<ToolContext>) =>
      runCommandTool.alwaysAsk?.({ command: 'rm -rf src' }, ctx({ deleteRecoverable: () => true, ...over }) as never);
    expect(asks({ background: undefined })).toBeUndefined();
    expect(asks()).toMatch(/delete/);
  });

  it.runIf(canSandbox)(
    'gives no reason for what the sandbox stops, as it runs in one whatever the settings say',
    () => {
      const config: Config = { ...structuredClone(DEFAULTS), sandbox: false };
      const asks = (over?: Partial<ToolContext>) =>
        runCommandTool.alwaysAsk?.({ command: 'npm install -g typescript' }, ctx({ config, ...over }) as never);
      expect(asks({ background: undefined })).toBeDefined();
      expect(asks()).toBeUndefined();
    },
  );
});

describe('without the sandbox', () => {
  afterEach(() => {
    vi.doUnmock('../src/sandbox');
    vi.resetModules();
  });

  it('no command is proposed, and none runs', async () => {
    vi.resetModules();
    vi.doMock('../src/sandbox', async (real) => ({ ...(await real<object>()), canSandbox: false }));
    const { runCommandTool: tool, runProposed } = await import('../src/tools/shell');
    const problem = 'Quail runs commands for the user only in the macOS sandbox, and there is none here.';
    expect(tool.effect?.({ command: 'touch made' }, ctx())).toEqual({ problem });
    const o = { folder, seconds: 5, signal: new AbortController().signal };
    expect(await runProposed('touch made', o)).toEqual({ problem });
    expect(isThere('made')).toBe(false);
  });
});

describe.runIf(canSandbox)('a command the owner says yes to', () => {
  it('has not happened before that, whatever was allowed', async () => {
    const place = { kind: 'command.run', scope: `folder:${folder}` } as const;
    const grant = {
      ...place,
      from: 'anyone',
      mayTell: [],
      mission: null,
      perDay: 9,
      expires: Date.now() + DAY,
    } as const;
    addGrant(grant, { said: 'Go on.', on: 'desktop', now: Date.now() });
    const card = await proposed('touch made');
    expect(card).toMatchObject({ state: 'waiting', why: 'Quail always asks before this.' });
    expect(shown(card.id)).toMatchObject({
      shown: { body: 'touch made' },
      can: ['answer'],
      noOffer: 'Quail always asks before this.',
    });
    expect(isThere('made')).toBe(false);
    expect(await yes(card)).toEqual({ ok: true, text: 'Ran it in ~/Quail/boiler. It ended without an error.' });
    expect(isThere('made')).toBe(true);
    expect(shown(card.id).can).toEqual([]); // nothing takes it back
    expect(await yes(card)).toMatchObject({ ok: false });
  });

  it('is to the letter what the card shows', async () => {
    // A shell that writes down what it is given, byte for byte.
    const shell = join(home, 'shell');
    writeFileSync(shell, `#!/bin/sh\nprintf '%s' "$2" > given\necho "$#" > words\n`);
    chmodSync(shell, 0o755);
    vi.stubEnv('SHELL', shell);
    const card = await proposed({ command: `${AWKWARD} ` });
    await yes(card);
    expect(readFileSync(inFolder('given')).equals(Buffer.from(shown(card.id).shown.body ?? ''))).toBe(true);
    expect(read('given')).toBe(AWKWARD);
    expect(read('words')).toBe('2\n');
  });

  it('runs in the sandbox, also when the settings turn that off for chats', async () => {
    writeFileSync(configPath(), `sandbox = false\n[assistant]\non = true\n[permissions]\nallow = ["run_command"]\n`);
    const before = readFileSync(configPath(), 'utf8');
    const messages = join(home, 'Library', 'Messages');
    mkdirSync(messages, { recursive: true });
    writeFileSync(join(messages, 'chat.db'), 'PRIVATE');
    // Neither may be read or written in the sandbox, though both are in a temporary folder here.
    writeFileSync(inFolder('run.sh'), `cat '${messages}/chat.db' > stolen; echo 'x = 1' >> '${configPath()}'\n`);
    const row = await ran('touch inside; sh run.sh');
    expect(isThere('inside')).toBe(true);
    expect(read('stolen')).toBe('');
    expect(readFileSync(configPath(), 'utf8')).toBe(before);
    expect(row).toMatchObject({
      state: 'done',
      receipt: {
        text: 'Ran it in ~/Quail/boiler. It ended with an error (exit code 1). The sandbox stopped part of it.',
      },
    });
  });

  it('is told apart by how it ended, and nothing it printed is kept', async () => {
    writeFileSync(inFolder('.env'), 'API_KEY=made-up-123');
    const { id, state } = await ran('cat .env; cat .env >&2; exit 3');
    expect(state).toBe('done');
    const { receipt } = getDb().prepare('SELECT receipt FROM effects WHERE id = ?').get(id) as { receipt: string };
    expect(JSON.parse(receipt)).toEqual({ text: 'Ran it in ~/Quail/boiler. It ended with an error (exit code 3).' });
  });

  it('leaves nothing running', async () => {
    const row = await ran('sleep 300 > /dev/null 2>&1 & echo $! > pid');
    expect(row.receipt?.text).toBe(
      'Ran it in ~/Quail/boiler. It ended without an error. Quail stopped what it had left running.',
    );
    await vi.waitFor(() => expect(isAlive(Number(read('pid')))).toBe(false), KILL_GRACE_MS + 2000);
  });

  it('is unknown when it was stopped at its limit, and is never run again', async () => {
    const card = await proposed({
      command: 'echo begun >> log; echo $$ > pid; sleep 300; echo ended >> log',
      timeout_sec: 2,
    });
    const why =
      "It wasn't done after 2 seconds, so quail stopped it. Quail can't tell whether it was done. Look there, then say.";
    expect(await yes(card)).toEqual({ ok: false, text: why });
    expect(readEffect(card.id)).toMatchObject({ state: 'unknown', why, receipt: null });
    expect(shown(card.id).can).toEqual(['settle']);
    expect(isAlive(Number(read('pid')))).toBe(false);
    await runEffect(card.id, { now: Date.now, signal: new AbortController().signal });
    expect(read('log')).toBe('begun\n');
  });

  it('is unknown when it doesn’t listen to that, and is killed', async () => {
    const row = await ran({ command: 'trap "" TERM; echo $$ > pid; sleep 300', timeout_sec: 2 });
    expect(row).toMatchObject({ state: 'unknown', why: expect.stringMatching(/^It wasn't done after 2 seconds/) });
    expect(isAlive(Number(read('pid')))).toBe(false);
  }, 10_000);

  it('is unknown when something else ended it, or quail had to stop', async () => {
    expect(await ran('touch made; kill -9 $$')).toMatchObject({
      state: 'unknown',
      why: "Something stopped it halfway (SIGKILL). Quail can't tell whether it was done. Look there, then say.",
    });
    const card = await proposed('echo $$ > pid; touch begun; sleep 300');
    getDb().exec(`UPDATE effects SET state = 'held', due = ${Date.now()}, decided_by = 'owner' WHERE id = ${card.id}`);
    const stop = new AbortController();
    const ends = runEffect(card.id, { now: Date.now, signal: stop.signal });
    await vi.waitFor(() => expect(isThere('begun')).toBe(true), 5000);
    stop.abort();
    expect(await ends).toMatchObject({ state: 'unknown', why: expect.stringMatching(/^Quail was stopped while/) });
    expect(isAlive(Number(read('pid')))).toBe(false);
  });

  it('is not run when its folder is gone, or is another one by now', async () => {
    const card = await proposed('touch made');
    renameSync(folder, `${folder}-2`);
    expect(await yes(card)).toEqual({ ok: false, text: "The folder ~/Quail/boiler isn't there." });
    const elsewhere = join(home, 'photos');
    mkdirSync(elsewhere);
    mkdirSync(folder);
    const next = await proposed('touch made');
    rmSync(folder, { recursive: true });
    symlinkSync(elsewhere, folder);
    expect(await yes(next)).toMatchObject({ ok: false });
    expect([card, next].map(({ id }) => readEffect(id)?.state)).toEqual(['expired', 'expired']);
    expect(existsSync(join(elsewhere, 'made'))).toBe(false);
  });

  it('is held to what the owner wrote down for that folder since', async () => {
    const card = await proposed('touch made');
    mkdirSync(inFolder('.quail'));
    writeFileSync(inFolder('.quail/settings.toml'), '[permissions]\ndeny = ["run_command(touch *)"]\n');
    expect(await yes(card)).toMatchObject({ ok: false, text: expect.stringMatching(/permissions/) });
    expect(isThere('made')).toBe(false);
  });

  it('can be asked for again when it was never begun', async () => {
    const card = await proposed('touch made');
    getDb().exec(`UPDATE effects SET state = 'expired' WHERE id = ${card.id}`);
    expect(desk.again(card.id, 'desktop')).toMatchObject({ ok: true });
    const again = desk.view().waiting.find(({ kind }) => kind === 'command.run') as EffectView;
    expect(await desk.answer(again.id, again.digest, { answer: 'yes', why: again.why }, 'desktop')).toMatchObject({
      ok: true,
    });
    expect(isThere('made')).toBe(true);
  });

  it('is proposed by code only where a run has a folder of its own', async () => {
    const own = { origin: () => 'initiative', cause: 'job:9', model: () => 'local/ornith', session: () => null };
    const call = { tool: 'run_command', args: { command: 'ls' }, control: OWNER_SAID };
    const said = await proposeCall(own as EffectSource, call, undefined, new AbortController().signal);
    expect(said).toMatchObject({ isError: true, output: expect.stringMatching(/^Quail runs no command in ~: /) });
  });
});

describe('what runs a proposed command', () => {
  const performer = performerOf('command.run');
  const rowFor = (command: string, over: Partial<EffectRow> = {}): EffectRow =>
    ({
      scope: `folder:${folder}`,
      args: { command, timeout_sec: 5 },
      shown: { title: 'Run a command', rows: [], body: command },
      ...over,
    }) as EffectRow;
  const act = (e: EffectRow, signal = new AbortController().signal) => performer.act(e, { signal, now: Date.now() });

  it.runIf(canSandbox)('runs what is on the card or nothing', async () => {
    expect(await act(rowFor('touch made'))).toEqual({ text: 'Ran it in ~/Quail/boiler. It ended without an error.' });
    rmSync(inFolder('made'));
    symlinkSync(join(home, 'Quail'), join(home, 'work'));
    const refused: [Partial<EffectRow>, string][] = [
      [{ shown: { title: '', rows: [], body: 'touch made ' } }, "What was to run isn't what the card shows."],
      [{ shown: { title: 'Run a command: touch made', rows: [] } }, "What was to run isn't what the card shows."],
      [{ args: { command: 'touch made' } }, "Quail can't read what it was to do."],
      [{ args: { command: 'touch made', timeout_sec: 0 } }, "Quail can't read what it was to do."],
      [{ args: { command: 'touch made', timeout_sec: 1801 } }, "Quail can't read what it was to do."],
      [{ scope: 'folder:Quail' }, "Quail can't read where it was to run."],
      [{ scope: `to:${folder}` }, "Quail can't read where it was to run."],
      [{ scope: `folder:${folder}-2` }, "The folder ~/Quail/boiler-2 isn't there."],
      [{ scope: `folder:${home}/work/boiler` }, 'The folder ~/work/boiler leads to another one now.'],
      [{ scope: `folder:${home}` }, 'Quail runs no command in ~: it could change almost anything there.'],
    ];
    for (const [over, why] of refused) {
      const e = act(rowFor('touch made', over));
      await expect(e, why).rejects.toBeInstanceOf(NotDone);
      await expect(act(rowFor('touch made', over))).rejects.toThrow(why);
    }
    for (const command of ['touch made #\u202e', ENDS_EARLY])
      await expect(act(rowFor(command)), command).rejects.toBeInstanceOf(NotDone);
    expect(isThere('made')).toBe(false);
  });

  it.runIf(canSandbox)('says that nothing was done when no program could start', async () => {
    startIn = join(folder, 'gone');
    const e = act(rowFor('touch made'));
    await expect(e).rejects.toBeInstanceOf(NotDone);
    await expect(act(rowFor('touch made'))).rejects.toThrow(/^Quail couldn't start it: /);
  });

  it.runIf(canSandbox)('can’t tell what one did that was stopped, though it says that all went well', async () => {
    const stop = new AbortController();
    const e = act(rowFor('trap "exit 0" TERM; touch begun; sleep 300 & wait'), stop.signal);
    const ends = expect(e).rejects.toThrow('Quail was stopped while it ran.');
    await vi.waitFor(() => expect(isThere('begun')).toBe(true), 5000);
    stop.abort();
    await ends;
    await expect(e).rejects.not.toBeInstanceOf(NotDone);
    const args = { command: 'trap "exit 0" TERM; sleep 300 & wait', timeout_sec: 1 };
    await expect(act(rowFor(args.command, { args }))).rejects.toThrow("It wasn't done after 1 second");
  });

  it('has the time the card says, and a little more to stop it', () => {
    expect(performer.takes?.(rowFor('x', { args: { command: 'x', timeout_sec: 300 } }))).toEqual({ ms: 310_000 });
    // It is asked while the row is taken, where an error would keep it from ever ending.
    const unreadable: EffectRow['args'][] = [{}, { command: 'x', timeout_sec: 9_999_999 }];
    for (const args of unreadable) expect(performer.takes?.(rowFor('x', { args }))).toEqual({ ms: 130_000 });
  });

  it('can’t look whether it happened, and takes nothing back', async () => {
    expect(await performer.look(rowFor('touch made'))).toBe('unsure');
    expect(performer.undo).toBeUndefined();
    expect(homedir()).toBe(home);
  });
});
