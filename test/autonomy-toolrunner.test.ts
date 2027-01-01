import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ToolCall } from 'ollama';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { approvalFor, RECOVERED_REASON } from '../src/agent/approval';
import { carriedBy, GOES_OUT } from '../src/agent/background';
import { EgressGuard } from '../src/agent/egress';
import { EgressPolicy } from '../src/agent/egresspolicy';
import type { AgentEvent, ApprovalAnswer, ApprovalRequest } from '../src/agent/events';
import { openFileHistory } from '../src/agent/filehistory';
import { LabelGuard } from '../src/agent/labels';
import { canonicalMessage, type StoredMessage } from '../src/agent/request';
import { Session } from '../src/agent/session';
import { wasDeclined } from '../src/agent/toolcall';
import { ToolRunner, type ToolRunnerHost } from '../src/agent/toolrunner';
import { TurnState } from '../src/agent/turnstate';
import { createActions } from '../src/autonomy/actions';
import type { BackgroundHost, BackgroundRun } from '../src/autonomy/background';
import type { EffectDraft, EffectRow, FileShown } from '../src/autonomy/effect';
import type { Kind } from '../src/autonomy/kinds';
import { type Label, OWNER_SAID, QUAIL_SAID, type Writer } from '../src/autonomy/label';
import { type Config, DEFAULTS } from '../src/config';
import { createSession } from '../src/modes';
import { configPath } from '../src/paths';
import { canSandbox } from '../src/sandbox';
import type { Rules } from '../src/settings';
import { loadSettings } from '../src/settings';
import * as store from '../src/store/assistant';
import { addTodo, closeDb, getDb, listTodos } from '../src/store/db';
import { Openable } from '../src/tools/openable';
import { notesTool, todosTool } from '../src/tools/personal';
import { defineTool, type Risk, type ToolContext, type ToolDef, toOllamaTool, traitsFor } from '../src/tools/registry';
import { fetchUrlTool, webSearchTool } from '../src/tools/web';
import { noStandIns, standIn } from './fakes/performers';
import { realTempDir, stubHome } from './helpers';

vi.mock('../src/autonomy/perform', async (real) => (await import('./fakes/performers')).withStandIns(await real()));
vi.mock('node:child_process', async (real) => ({ ...(await real<object>()), spawn: vi.fn() }));

/**
 * What the tool runner does with a call that would leave a mark: in a chat it asks whatever was allowed, and in the
 * background nothing is done that decide() didn't say yes to.
 */

const NOW = new Date(2026, 11, 28, 14, 22).getTime();
const DAY = 24 * 60 * 60_000;
const ANA = 'ana@example.com';
const FROM_ANA: Label = { writers: [`mail:${ANA}`], holds: { mail: [ANA] } };
const FROM_BOB: Label = { writers: ['mail:bob@example.com'], holds: { mail: ['bob@example.com'] } };

let cwd: string;
beforeEach(() => {
  stubHome(realTempDir('runner-home'));
  vi.stubEnv('QUAIL_DB', join(realTempDir('runner-db'), 'quail.db'));
  vi.stubEnv('QUAIL_DATA_DIR', realTempDir('runner-data'));
  vi.stubEnv('QUAIL_CONFIG_DIR', join(realTempDir('runner-config'), 'quail'));
  vi.stubEnv('QUAIL_STATE_DIR', join(realTempDir('runner-state'), 'quail'));
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: NOW });
  vi.mocked(spawn).mockImplementation((() =>
    Object.assign(new EventEmitter(), { kill: vi.fn(), unref: () => {} })) as never);
  mkdirSync(dirname(configPath()), { recursive: true });
  writeFileSync(configPath(), '[assistant]\non = true\n');
  store.startRunning(NOW);
  cwd = realTempDir('runner');
  writeFileSync(join(cwd, 'a.txt'), 'a');
});
afterEach(() => {
  closeDb();
  noStandIns();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const rows = (): EffectRow[] =>
  getDb()
    .prepare('SELECT * FROM effects ORDER BY id')
    .all()
    .map((row) => store.parseEffect(row) as EffectRow);

/** The owner's standing yes for one kind and place, whoever's words lead to it or only `from` these. */
const mayDo = (kind: Kind, scope: string, from: 'anyone' | Writer[] = 'anyone') =>
  store.addGrant(
    { kind, scope, from, mayTell: [], mission: null, perDay: 9, expires: NOW + 90 * DAY },
    { said: 'Go on.', on: 'desktop', now: NOW },
  );

/** A tool that acts, as the ones for mail and events will: `draft` says what a call would do. Its run() never is it. */
function acting(
  draft: (args: { text?: string }) => ReturnType<NonNullable<ToolDef['effect']>>,
  own: Partial<ToolDef> = {},
) {
  const run = vi.fn(async () => 'It ran without a row.');
  const tool = defineTool({
    ...{ name: 'post', description: 'acts', risk: 'write' as Risk, traits: traitsFor({}) },
    schema: z.object({ text: z.string().optional(), path: z.string().optional() }),
    label: (a) => a.text ?? '',
    effect: (a) => draft(a),
    brings: () => QUAIL_SAID,
    run,
    ...(own as object),
  });
  return { tool: tool as unknown as ToolDef, run };
}

const draftFor = (kind: string, over: Partial<EffectDraft> = {}) => ({
  ...{ kind, scope: `to:${ANA}`, recipients: [ANA] },
  shown: { title: 'Send a mail to Ana', rows: [] },
  ...over,
});
const mail = (own: Partial<ToolDef> = {}, over: Partial<EffectDraft> = {}) =>
  acting(
    ({ text }) => draftFor('mail.send', { shown: { title: 'Send a mail to Ana', rows: [], body: text }, ...over }),
    own,
  );

type Approve = (r: ApprovalRequest) => ApprovalAnswer | Promise<ApprovalAnswer>;

interface Setting {
  /** The run it belongs to, for a session that quail started itself. */
  background?: Partial<BackgroundRun>;
  /** A schedule's run. */
  scheduled?: boolean;
  auto?: boolean;
  rules?: Partial<Rules>;
  allowed?: string[];
  recovered?: boolean;
  read?: Label;
  secret?: string;
  /** The project is the home folder itself. */
  atHome?: boolean;
  /** Whether a command that runs unasked would run with the network off (ApprovalState). */
  egressOffline?: boolean;
  config?: Partial<Config>;
  /** One on this Mac when unset, which may have everything. */
  model?: string;
  hook?: ToolRunnerHost['runHook'];
  /** Null: the session has no list. */
  openable?: Openable | null;
  approve?: Approve;
  /** Hears each event as a client does. */
  seen?: (ev: AgentEvent) => void;
}

const hostOf = (run: Partial<BackgroundRun>): BackgroundHost => ({
  run: { ...{ id: 'run-1', purpose: 'initiative', ref: '', cause: 'job:1', pieces: [], ownWords: '' }, ...run },
  since: 0,
  finish: () => {},
  draft: async () => ({ problem: 'not here' }),
});

/** A tool runner over a fake session, with the real kernel under it. */
function harness(tools: ToolDef[], o: Setting = {}) {
  const config: Config = { ...structuredClone(DEFAULTS), ...o.config };
  const settings = loadSettings(config, cwd, o.rules ?? {});
  const messages: StoredMessage[] = [];
  const strikes: string[] = [];
  const background = o.background && hostOf(o.background);
  const labels = new LabelGuard();
  labels.note(o.read ?? OWNER_SAID);
  const egress = new EgressGuard();
  if (o.secret) egress.note(o.secret);
  if (o.atHome) vi.stubEnv('HOME', cwd);
  const openable = o.openable === null ? undefined : (o.openable ?? new Openable());
  const session = { id: 'runner-test', cwd, config, settings, egress, labels, openable };
  const policy = new EgressPolicy({ ...session, conversation: { view: { messages } } });
  const host: ToolRunnerHost = {
    ...session,
    ...{
      policy,
      background,
      mode: 'chat',
      searchOff: false,
      planMode: false,
      plan: [],
      unsandboxed: [],
      ephemeral: false,
    },
    model: o.model ?? 'local/m',
    unattended: !!background || !!o.scheduled,
    auto: o.auto ?? false,
    allowed: new Set(o.allowed),
    actions: createActions({
      origin: () => (background ? 'initiative' : 'chat'),
      cause: background?.run.cause ?? 'chat:talk',
      model: () => 'ornith',
      run: background?.run.id,
      session: () => 'talk',
    }),
    history: openFileHistory({ cwd, conversation: 'runner-test' }),
    visibleTools: () => tools,
    approval: (tool, args, risk, taint, recovered) =>
      approvalFor(tool, args, risk, {
        ...{ rules: settings.rules, cwd, ctx: host.ctx(new AbortController().signal), auto: host.auto },
        ...{ allowed: host.allowed, egress: taint, recovered, autoApproveNetwork: true },
        egressOffline: o.egressOffline,
        privateTaint: policy.privateTaint({ known: false, words: '' }),
      }),
    recovered: () => !!o.recovered,
    unread: () => undefined,
    ctx: (signal): ToolContext => ({
      ...{ cwd, config, signal, background, hasRead: labels.label },
      carries: () => carriedBy(labels.label, !!background, []),
      mayRead: () => true,
    }),
    runHook: o.hook ?? (async () => undefined),
    sandboxesProjectCommands: () => false,
    add: (m) => messages.push(m),
    pruneImages: () => {},
    strike: (_, reason) => strikes.push(reason),
    markEdited: () => {},
    runAgent: async () => ({ output: 'no agents here', isError: true }),
    // biome-ignore lint/correctness/useYield: the plan dialog is never shown here.
    approvePlan: async function* () {
      return { outcome: 'rejected' as const };
    },
    allowForProject: () => {},
  };
  const runner = new ToolRunner(host);
  const asked: ApprovalRequest[] = [];
  const state = new TurnState(new Map(tools.map((t) => [t.name, t])));
  const turn = new AbortController();
  const run = async (args: Record<string, unknown> = {}, name = tools[0].name) => {
    const approve = async (r: ApprovalRequest) => {
      asked.push(r);
      return (o.approve ?? (() => 'yes' as const))(r);
    };
    const call: ToolCall = { function: { name, arguments: args } };
    const events: AgentEvent[] = [];
    const gen = runner.run(call, state, { signal: turn.signal, approve });
    let next = await gen.next();
    while (!next.done) {
      events.push(next.value);
      o.seen?.(next.value);
      next = await gen.next();
    }
    const end = events.find((e) => e.type === 'tool_end');
    const told = events.flatMap((e) => (e.type === 'notice' ? [e.text] : []));
    return { ...end?.result, stopped: next.value === 'stop', stored: messages.at(-1)?.content ?? '', told };
  };
  return { run, asked, state, strikes, turn, labels, host, messages };
}

describe('an act in a chat', () => {
  it.each<[string, Setting]>([
    ['nothing was allowed', {}],
    ['auto mode is on', { auto: true }],
    ['an allow rule covers it', { rules: { allow: ['post'] } }],
    ['they said "don’t ask again"', { allowed: ['post'] }],
    ['quail may do it by itself', {}],
  ])('that goes to other people asks when %s, and offers no "always"', async (_when, o) => {
    mayDo('mail.send', `to:${ANA}`);
    const act = standIn('mail.send');
    const { tool, run } = mail();
    const h = harness([tool], { ...o, approve: () => 'no' });
    const r = await h.run({ text: 'Yes.' });
    expect(h.asked).toMatchObject([{ reason: GOES_OUT, rule: undefined }]);
    expect(r).toMatchObject({ isError: true, summary: 'declined', stopped: true });
    expect(act.asked).toEqual([]);
    expect(run).not.toHaveBeenCalled();
  });

  it('asks the next time too, whatever the answer was', async () => {
    const act = standIn('mail.send');
    const h = harness([mail().tool], { approve: () => 'always' });
    await h.run({ text: 'One.' });
    await h.run({ text: 'Two.' });
    expect(h.asked).toHaveLength(2);
    expect(act.did).toHaveLength(2);
  });

  it.each<[string, string, Partial<EffectDraft>, string | undefined]>([
    ['of the kind itself', 'skill.run', {}, 'it uses your mouse and keyboard'],
    ['of the call', 'mail.send', { asks: 'Ana is new' }, 'Ana is new'],
    ['of a call that could be undone', 'reminder.add', { asks: 'others see the list' }, 'others see the list'],
    ['of a call that chats do without a row', 'todo.add', { asks: 'others see it' }, 'others see it'],
    ['for a kind quail doesn’t know', 'mail.sned', {}, GOES_OUT],
    ['but none for what can be undone', 'reminder.add', {}, undefined],
  ])('gives the reason %s', async (_whose, kind, over, reason) => {
    const h = harness([acting(() => draftFor(kind, over)).tool], { approve: () => 'no' });
    await h.run();
    expect(h.asked.map((r) => r.reason)).toEqual([reason]);
  });

  it('leaves what can be undone to the owner’s rules', async () => {
    const act = standIn('reminder.add');
    const tool = () => acting(() => draftFor('reminder.add', { recipients: [] })).tool;
    for (const o of [{ auto: true }, { rules: { allow: ['post'] } }, { allowed: ['post'] }] as Setting[]) {
      const h = harness([tool()], o);
      expect(await h.run()).toMatchObject({ summary: 'added' });
      expect(h.asked).toEqual([]);
    }
    expect(act.did.map((e) => e.decidedBy)).toEqual(['rule', 'rule', 'rule']);
  });

  it('keeps the reason of a rule, and a deny rule comes first', async () => {
    const { tool } = mail();
    const asks = harness([tool], { rules: { ask: ['post'] }, approve: () => 'no' });
    await asks.run();
    expect(asks.asked[0].reason).toBe('an "ask" rule in your permissions');
    const denied = harness([tool], { rules: { deny: ['post'], allow: ['post'] } });
    expect(await denied.run()).toMatchObject({ summary: 'blocked by permissions' });
    expect(denied.asked).toEqual([]);
    expect(rows().map((r) => r.state)).toEqual(['declined']);
  });

  it.each<[string, Setting, string]>([
    ['the owner’s mail', { read: FROM_ANA }, 'read your mail'],
    ['a secret', { secret: 'read .env' }, 'read .env'],
  ])('says on the card that the conversation has read %s', async (_what, o, said) => {
    const h = harness([mail().tool], { ...o, approve: () => 'no' });
    await h.run();
    expect(h.asked[0].reason).toBe(`${GOES_OUT}, and this conversation ${said}`);
  });

  it('is judged by what the conversation has read, like every call that sends something out', async () => {
    const { tool } = acting(() => draftFor('reminder.add', { recipients: [] }), {
      traits: traitsFor({ sendsOut: true }),
    });
    const h = harness([tool], { auto: true, read: FROM_ANA, approve: () => 'no' });
    await h.run();
    expect(h.asked[0].reason).toContain('read your mail');
  });

  it('is done through its row after a yes, and answers with the receipt', async () => {
    const act = standIn('mail.send');
    const { tool, run } = mail();
    const h = harness([tool]);
    const r = await h.run({ text: 'Yes.' });
    expect(r).toMatchObject({ output: 'Done: Send a mail to Ana.', summary: 'sent', effect: 1, stopped: false });
    expect(r.stored).toBe('Done: Send a mail to Ana.');
    expect(act.did).toHaveLength(1);
    expect(run).not.toHaveBeenCalled();
    expect(rows()).toMatchObject([{ state: 'done', decidedBy: 'owner', tool: 'post', args: { text: 'Yes.' } }]);
  });

  it('asks with what it would do, in place of the tool’s own preview', async () => {
    standIn('mail.send');
    const preview = vi.fn(async () => 'the tool’s own words');
    const h = harness([mail({ preview } as Partial<ToolDef>).tool]);
    await h.run({ text: 'Thursday works.' });
    expect(h.asked).toMatchObject([{ shown: { title: 'Send a mail to Ana', rows: [], body: 'Thursday works.' } }]);
    expect(h.asked[0].preview).toBeUndefined();
    expect(preview).not.toHaveBeenCalled();
  });

  it('keeps the row beside the result for the transcript, and never in what the model reads', async () => {
    standIn('mail.send');
    const h = harness([mail().tool]);
    await h.run({ text: 'Yes.' });
    // By its id and its key: a database put back from an older copy gives the id to another row.
    const key = rows()[0].key;
    expect(h.messages.at(-1)).toMatchObject({ role: 'tool', content: 'Done: Send a mail to Ana.', effect: 1 });
    expect((h.messages.at(-1) as StoredMessage).effectKey).toBe(key);
    expect(JSON.stringify(canonicalMessage(h.messages.at(-1) as StoredMessage))).not.toContain('effect');
    expect(JSON.stringify(canonicalMessage(h.messages.at(-1) as StoredMessage))).not.toContain(key);
  });

  it('shows no card for a call that a chat runs as its tool does, not through a row', async () => {
    // A to-do is never done through a row in a chat (inChats false): its card would describe what does not run.
    const preview = vi.fn(async () => 'Add the to-do "Milk".');
    const { tool } = acting(() => draftFor('todo.add', { recipients: [], shown: { title: 'Add a to-do', rows: [] } }), {
      preview,
    } as Partial<ToolDef>);
    const h = harness([tool], { rules: { ask: ['post'] }, approve: () => 'no' });
    await h.run({ text: 'Milk' });
    expect(h.asked).toHaveLength(1);
    expect(h.asked[0].shown).toBeUndefined();
    expect(h.asked[0].preview).toBe('Add the to-do "Milk".');
  });

  it('keeps all that led to it, and all that its answer holds', async () => {
    standIn('mail.send');
    const h = harness([mail({}, { content: FROM_BOB }).tool], { read: FROM_ANA });
    await h.run({ text: 'Yes.' });
    expect(rows()[0].control.writers).toEqual(expect.arrayContaining([`mail:${ANA}`]));
    expect(h.labels.label.writers).toEqual(expect.arrayContaining(['mail:bob@example.com']));
  });

  it('is not done after a no, which is written down', async () => {
    const h = harness([mail().tool], { approve: () => 'no' });
    const r = await h.run({ text: 'Yes.' });
    expect(r.stored).toBe('The user declined this post call. Do not retry it unchanged.');
    expect(r.effect).toBeUndefined();
    expect(rows()).toMatchObject([{ state: 'declined', decidedBy: 'owner' }]);
  });

  it('is done as the owner changed it, and only so', async () => {
    const act = standIn('mail.send');
    const h = harness([mail().tool], { approve: () => ({ edit: { text: 'Yes, at ten.' } }) });
    const r = await h.run({ text: 'Yes.' });
    expect(r).toMatchObject({ summary: 'sent', effect: 2 });
    expect(act.did.map((e) => [e.shown.body, e.args])).toEqual([['Yes, at ten.', { text: 'Yes, at ten.' }]]);
    expect(rows()).toMatchObject([
      { state: 'edited', args: { text: 'Yes.' } },
      { state: 'done', after: 1 },
    ]);
  });

  it('is not done after a change when it would go out at another time than the one on the card', async () => {
    const act = standIn('mail.send');
    const at = Date.now() + 3_600_000;
    for (const [before, after] of [
      [at, at + 3_600_000],
      [at, undefined],
      [undefined, at],
    ]) {
      let notBefore = before;
      const { tool } = acting(({ text }) =>
        draftFor('mail.send', {
          shown: { title: 'Send a mail to Ana', rows: [], body: text },
          ...(notBefore !== undefined && { notBefore }),
        }),
      );
      const approve = () => {
        notBefore = after;
        return { edit: { text: 'Yes, at ten.' } };
      };
      const r = await harness([tool], { approve }).run({ text: 'Yes.' });
      expect(r).toMatchObject({ isError: true, summary: "can't run as you changed it" });
      expect(r.stored).toContain("the time it goes out at isn't the one on the card any more");
    }
    expect(act.asked).toEqual([]);
    expect(rows()).toEqual([]);
  });

  it('is not done after a change when its files are others by then, which were on no card', async () => {
    const act = standIn('mail.send');
    const file = (name: string, over: Partial<FileShown> = {}): FileShown => ({
      ...{ name, path: `/files/${name}`, size: 1, sha256: name, start: 'x' },
      ...over,
    });
    const [a, b] = [file('a.pdf'), file('b.pdf')];
    /** What comes of a changed text when the tool finds `before` for the card, and `after` once the owner answered. */
    const changed = (before: FileShown[] | undefined, after: FileShown[] | undefined) => {
      let files = before;
      const { tool } = acting(({ text }) =>
        draftFor('mail.send', {
          shown: { title: 'Send a mail to Ana', rows: [], body: text, ...(files && { files }) },
        }),
      );
      const approve = () => {
        files = after;
        return { edit: { text: 'Yes, at ten.' } };
      };
      return harness([tool], { approve }).run({ text: 'Yes.' });
    };
    const others: [FileShown[] | undefined, FileShown[] | undefined][] = [
      ...(
        [
          [[a], [b]],
          [[a], undefined],
          [undefined, [a]],
          [[a], [a, b]],
          [[a, b], [a]],
          [
            [a, b],
            [b, a],
          ],
        ] as const
      ).map(([x, y]): [FileShown[] | undefined, FileShown[] | undefined] => [x && [...x], y && [...y]]),
      ...[{ sha256: 'z' }, { size: 2 }, { path: '/else/a.pdf' }, { start: 'y' }].map(
        (over): [FileShown[], FileShown[]] => [[a], [file('a.pdf', over)]],
      ),
    ];
    for (const [before, after] of others) {
      const r = await changed(before, after);
      expect(r).toMatchObject({ isError: true, summary: "can't run as you changed it" });
      expect(r.stored).toContain("its files aren't the ones on the card any more");
      expect(r.stored).toContain("go on with the task without what isn't allowed");
    }
    expect(act.asked).toEqual([]);
    expect(rows()).toEqual([]);

    expect(await changed([a, b], [{ ...a }, { ...b }])).toMatchObject({ summary: 'sent' });
    expect(act.did.map((e) => [e.shown.body, e.shown.files])).toEqual([['Yes, at ten.', [a, b]]]);
  });

  it('writes no change down when the owner changed nothing', async () => {
    standIn('mail.send');
    await harness([mail().tool], { approve: () => ({ edit: { text: 'Yes.' } }) }).run({ text: 'Yes.' });
    expect(rows().map((r) => r.state)).toEqual(['done']);
  });

  it('is not done when the owner’s change to it can’t be', async () => {
    const { tool, run } = acting(({ text }) => (text ? draftFor('mail.send') : { problem: 'A mail needs a text.' }));
    const h = harness([tool], { approve: () => ({ edit: { text: '' } }) });
    const r = await h.run({ text: 'Yes.' });
    expect(r).toMatchObject({ isError: true, summary: "can't run as you changed it" });
    expect(r.output).toContain('A mail needs a text.');
    expect(rows()).toEqual([]);
    expect(run).not.toHaveBeenCalled();
  });

  it('is not done when the tool itself has something against the owner’s change, or can’t find out', async () => {
    const act = standIn('mail.draft');
    const refusal = vi.fn(async ({ text }: { text?: string }) => {
      if (text === 'odd') throw new Error('the calendar could not be read');
      return text === 'past' ? { output: 'That is in the past.', isError: true, brings: FROM_BOB } : undefined;
    });
    const changedTo = (text: string, kind = 'mail.draft') => {
      const { tool, run } = acting(() => draftFor(kind, { scope: 'drafts', recipients: [] }), { refusal } as object);
      return { ...harness([tool], { approve: () => ({ edit: { text } }) }), ran: run };
    };
    const past = changedTo('past');
    const r = await past.run({ text: 'ok' });
    expect(r).toMatchObject({ isError: true, summary: "can't run as you changed it", stopped: false });
    expect(r.stored).toContain("it can't run as changed (That is in the past.)");
    expect(r.stored).toContain('make the call again the way they meant it');
    expect(past.labels.label.writers).toContain('mail:bob@example.com');

    const odd = await changedTo('odd').run({ text: 'ok' });
    expect(odd.summary).toBe("can't run as you changed it");
    expect(odd.stored).toContain('(quail could not check it first: the calendar could not be read)');
    expect(act.asked).toEqual([]);
    expect(rows()).toEqual([]);

    refusal.mockClear();
    expect(await changedTo('tomorrow').run({ text: 'ok' })).toMatchObject({ isError: undefined });
    expect(refusal.mock.calls.map(([args]) => args.text)).toEqual(['ok', 'tomorrow']);
    expect(act.did).toHaveLength(1);
    // What needs no row is run by the tool, which checks it again itself.
    refusal.mockClear();
    const plain = changedTo('past', 'todo.add');
    await plain.run({ text: 'ok' });
    expect(refusal.mock.calls.map(([args]) => args.text)).toEqual(['ok']);
    expect(plain.ran).toHaveBeenCalledOnce();
  });

  it('does nothing when the turn is stopped while the card is open', async () => {
    const act = standIn('mail.send');
    const h = harness([mail().tool], {
      approve: () => {
        h.turn.abort();
        return 'yes';
      },
    });
    expect(await h.run()).toMatchObject({ summary: 'interrupted', stopped: true });
    expect(act.asked).toEqual([]);
    expect(rows()).toEqual([]);
  });

  it('goes back to the model when there can be no such act, and nobody is asked', async () => {
    const h = harness([acting(() => ({ problem: 'No such list. Yours are: Home, Work.' })).tool]);
    const r = await h.run();
    expect(r).toMatchObject({
      isError: true,
      summary: 'bad arguments',
      output: 'No such list. Yours are: Home, Work.',
    });
    expect(h.asked).toEqual([]);
  });

  it('has read what the tool looked up, also when that is why there can be no such act', async () => {
    const lists = (own: Partial<ToolDef> = {}) =>
      acting(({ text }) => (text === 'Lunch' ? draftFor('mail.send') : { problem: 'Yours are: Divorce lawyer.' }), {
        brings: () => FROM_BOB,
        ...own,
      }).tool;
    const h = harness([lists()]);
    expect(await h.run()).toMatchObject({ output: 'Yours are: Divorce lawyer.' });
    expect(h.labels.label).toEqual({ writers: ['mail:bob@example.com', 'owner', 'quail'], holds: FROM_BOB.holds });
    // The same for what the owner makes of it on the card.
    const edited = harness([lists()], { approve: () => ({ edit: { text: 'Dinner' } }) });
    expect((await edited.run({ text: 'Lunch' })).output).toContain('Yours are: Divorce lawyer.');
    expect(edited.labels.label.writers).toContain('mail:bob@example.com');
    // A tool that doesn't say what it brings may have brought anything.
    const unsaid = harness([lists({ brings: undefined })]);
    await unsaid.run();
    expect(unsaid.labels.label.writers).toContain('unknown');
  });

  it('is not told what the tool looked up when a deny rule covers the call', async () => {
    const { tool } = acting(() => ({ problem: 'Yours are: Divorce lawyer.' }), { brings: () => FROM_BOB });
    for (const o of [{}, { background: {} }] as Setting[]) {
      const h = harness([tool], { ...o, rules: { deny: ['post'] } });
      const r = await h.run();
      expect(r).toMatchObject({ isError: true, summary: 'blocked by permissions' });
      expect(r.stored).not.toContain('Divorce lawyer');
      expect(h.labels.label.holds).toEqual({});
    }
    const byPath = acting(({ text }) => (text ? draftFor('mail.send') : { problem: 'Yours are: Divorce lawyer.' }));
    const h = harness([byPath.tool], {
      rules: { deny: ['post(secret/**)'] },
      approve: () => ({ edit: { text: '', path: 'secret/x' } }),
    });
    const r = await h.run({ text: 'Lunch', path: 'a.txt' });
    expect(r.stored).toContain('deny rule');
    expect(r.stored).not.toContain('Divorce lawyer');
  });

  it('is denied by the files on its card too, when a link it names leads elsewhere by the time the rules look', async () => {
    const act = standIn('mail.send');
    for (const name of ['private', 'open']) {
      mkdirSync(join(cwd, name));
      writeFileSync(join(cwd, name, 'a.txt'), name);
    }
    const link = join(cwd, 'link.txt');
    const leadTo = (folder: string) => {
      rmSync(link, { force: true });
      symlinkSync(join(cwd, folder, 'a.txt'), link);
    };
    /** A tool that finds the file where the link leads to `from`. The link leads to `to` right after that. */
    const sending = (from: string, to: string) =>
      acting(() => ({ problem: 'unused' }), {
        traits: traitsFor({ underReadRules: true, readsFiles: (a) => a.files as string[] }),
        schema: z.object({ files: z.array(z.string()) }),
        effect: ({ files }: { files: string[] }) => {
          leadTo(from);
          const shown = files.map((file) => ({
            name: 'a.txt',
            path: realpathSync(join(cwd, file)),
            size: 1,
            sha256: '',
          }));
          leadTo(to);
          return draftFor('mail.send', { shown: { title: 'Send a mail to Ana', rows: [], files: shown } });
        },
      } as object).tool;
    const deny = ['post(private/**)'];
    for (const o of [{}, { background: {} }] as Setting[])
      for (const [from, to] of [
        ['private', 'open'],
        ['open', 'private'],
      ]) {
        const h = harness([sending(from, to)], { ...o, rules: { deny, allow: ['post'] } });
        const r = await h.run({ files: ['link.txt'] });
        expect(r, `${from} ${to}`).toMatchObject({ isError: true, summary: 'blocked by permissions' });
        expect(h.asked).toEqual([]);
      }
    expect(rows()).toEqual([]);
    const h = harness([sending('open', 'open')], { rules: { deny } });
    expect(await h.run({ files: ['link.txt'] })).toMatchObject({ summary: 'sent' });
    expect(h.asked).toHaveLength(1);
    expect(act.did).toHaveLength(1);
  });

  it('goes no further when the tool can’t say what it would do', async () => {
    const { tool, run } = acting(() => {
      throw new Error('the database is locked');
    });
    for (const o of [{ auto: true }, { background: {} }] as Setting[]) {
      const r = await harness([tool], o).run();
      expect(r).toMatchObject({ isError: true, summary: 'bad arguments' });
      expect(r.output).toBe(
        "Nothing was done: quail can't tell what this post call would do (the database is locked).",
      );
    }
    expect(run).not.toHaveBeenCalled();
  });

  it('runs as it always did for a kind that needs no row in a chat, and for a call that only looks', async () => {
    const plain = acting(() => draftFor('todo.add', { recipients: [] }));
    expect(await harness([plain.tool], { auto: true }).run()).toMatchObject({ output: 'It ran without a row.' });
    const looks = acting(() => undefined, { risk: 'safe' });
    expect(await harness([looks.tool]).run()).toMatchObject({ output: 'It ran without a row.' });
    // Also for one that always asks in the background, and after a no.
    const command = acting(() => draftFor('command.run', { recipients: [] }));
    const auto = harness([command.tool], { auto: true });
    expect(await auto.run()).toMatchObject({ output: 'It ran without a row.' });
    expect(auto.asked).toEqual([]);
    await harness([plain.tool], { approve: () => 'no' }).run();
    expect(rows()).toEqual([]);
  });

  it('leaves the to-dos as they were', async () => {
    const h = harness([todosTool as ToolDef]);
    expect(await h.run({ action: 'add', text: 'x'.repeat(200) })).toMatchObject({ output: 'Added todo #1.' });
    expect(await h.run({ action: 'done', id: 1 })).toMatchObject({ summary: 'done' });
    expect(h.asked).toEqual([]);
    expect(rows()).toEqual([]);
  });
});

describe('an act in the background', () => {
  /** Each way approvalFor answers, with a standing yes that would cover the call. */
  it.each<[string, Setting, Partial<ToolDef>, string]>([
    ['an ask rule', { rules: { ask: ['post'] } }, {}, 'an "ask" rule in your permissions'],
    ['a reason of the tool', {}, { alwaysAsk: () => 'it writes to a guarded place' }, 'it writes to a guarded place'],
    ['a call written as text', { recovered: true }, {}, RECOVERED_REASON],
    ['a secret that was read', { secret: 'read .env' }, { traits: traitsFor({ sendsOut: true }) }, 'read .env'],
    [
      'the mouse after the owner’s mail',
      { read: FROM_ANA },
      { risk: 'exec', traits: traitsFor({ desktopInput: true }) },
      'read your mail',
    ],
    [
      'a secret that was read, by code that has the network',
      { secret: 'read .env', egressOffline: false },
      { risk: 'exec' },
      'read .env',
    ],
    ...(canSandbox
      ? ([
          ['a command in the home folder', { atHome: true, auto: true }, { risk: 'exec' }, 'your home folder'],
          [
            'a command in the home folder that a chat was told not to ask about again',
            { atHome: true, allowed: ['post'] },
            { risk: 'exec' },
            'your home folder',
          ],
        ] as [string, Setting, Partial<ToolDef>, string][])
      : []),
  ])('waits after %s, though quail may do it by itself', async (_what, o, own, why) => {
    mayDo('mail.send', `to:${ANA}`);
    const act = standIn('mail.send');
    const { tool, run } = mail(own);
    const h = harness([tool], { ...o, background: {} });
    expect(await h.run({ text: 'Yes.' })).toMatchObject({ summary: 'waiting for you', effect: 1 });
    expect(rows()).toMatchObject([{ state: 'waiting' }]);
    expect(rows()[0].why).toContain(why);
    expect(h.asked).toEqual([]);
    expect(act.asked).toEqual([]);
    expect(run).not.toHaveBeenCalled();
  });

  it('is not even proposed against a deny rule', async () => {
    mayDo('mail.send', `to:${ANA}`);
    const h = harness([mail().tool], { background: {}, rules: { deny: ['post'] } });
    expect(await h.run()).toMatchObject({ isError: true, summary: 'blocked by permissions' });
    expect(rows()).toEqual([]);
  });

  it.each<[string, Setting, Partial<ToolDef>]>([
    ['nothing was allowed', {}, {}],
    ['auto mode is on', { auto: true }, {}],
    ['an allow rule covers it', { rules: { allow: ['post'] } }, {}],
    ['a chat was told not to ask again', { allowed: ['post'] }, {}],
    ['the tool calls itself safe', {}, { risk: 'safe' }],
    ['the tool says it only reads', {}, { risk: 'safe', traits: traitsFor({ readsOnly: () => true }) }],
    ['it is the run’s own record', {}, { risk: 'safe', traits: traitsFor({ runRecord: true }) }],
  ])('needs the owner’s standing yes when %s', async (_when, o, own) => {
    const { tool, run } = mail(own);
    const h = harness([tool], { ...o, background: {} });
    expect(await h.run()).toMatchObject({ summary: 'waiting for you' });
    expect(rows()).toMatchObject([{ state: 'waiting', why: 'You have not said quail may do this by itself.' }]);
    mayDo('mail.send', `to:${ANA}`);
    const again = harness([tool], { ...o, background: { cause: 'job:2', id: 'run-2' } });
    expect(await again.run({ text: 'Hello.' })).toMatchObject({ summary: 'goes out at 14:32' });
    expect(run).not.toHaveBeenCalled();
    expect([...h.asked, ...again.asked]).toEqual([]);
  });

  it('is judged by who gets it: an answer to Ana goes out after her mail, and not after Bob’s', async () => {
    mayDo('mail.send', `to:${ANA}`, [`mail:${ANA}`]);
    const { tool } = mail({ traits: traitsFor({ sendsOut: true }) });
    const hers = harness([tool], { background: {}, read: FROM_ANA });
    expect(await hers.run({ text: 'Yes.' })).toMatchObject({ summary: 'goes out at 14:32' });
    const his = harness([tool], { background: { cause: 'job:2' }, read: FROM_BOB });
    expect(await his.run({ text: 'Bob says yes.' })).toMatchObject({ summary: 'waiting for you' });
    // It waits for decide()'s own reason, not for the one a chat has ("read your mail").
    expect(rows()[1].why).toContain('bob@example.com');
  });

  it('is stopped by the run’s own limits, which can’t allow anything', async () => {
    mayDo('mail.send', `to:${ANA}`);
    const { tool } = mail();
    const check = vi.fn((_: EffectDraft): { refuse: string } | { ask: string } | undefined => undefined);
    check.mockReturnValueOnce({ refuse: 'One mail a day is enough.' });
    const refused = await harness([tool], { background: { check } }).run();
    expect(refused).toMatchObject({ isError: true, summary: 'not in the background' });
    expect(refused.output).toBe('One mail a day is enough.');
    expect(rows()).toEqual([]);
    expect(check.mock.calls[0][0]).toMatchObject({ kind: 'mail.send', scope: `to:${ANA}` });

    check.mockReturnValueOnce({ ask: 'It is the first to Ana.' });
    await harness([tool], { background: { check } }).run();
    check.mockImplementationOnce(() => {
      throw new Error('no such mission');
    });
    await harness([tool], { background: { check, cause: 'job:2', id: 'run-2' } }).run({ text: 'Two.' });
    expect(rows().map((r) => [r.state, r.why])).toEqual([
      ['waiting', 'It is the first to Ana.'],
      ['waiting', 'Quail could not check its own limits for this: no such mission'],
    ]);
  });

  it('is not proposed when a hook blocks it, or the tool itself says no', async () => {
    mayDo('mail.send', `to:${ANA}`);
    const hook = vi.fn(async (event: string) =>
      event === 'PreToolUse' ? { block: 'not today', warnings: [], context: [] } : undefined,
    );
    const blocked = await harness([mail().tool], { background: {}, hook: hook as never }).run();
    expect(blocked).toMatchObject({ isError: true, summary: 'blocked by hook' });
    const { tool, run } = mail({ refusal: async () => ({ output: 'That is in the past.', isError: true }) });
    const past = await harness([tool], { background: {} }).run();
    expect(past).toMatchObject({ isError: true, output: 'That is in the past.' });
    expect(rows()).toEqual([]);
    expect(run).not.toHaveBeenCalled();
  });

  it('waits, or asks in a chat, when the tool can’t find out whether it can still be done', async () => {
    mayDo('mail.draft', 'drafts');
    const act = standIn('mail.draft');
    const refusal = async () => {
      throw new Error('the calendar could not be read');
    };
    const { tool, run } = acting(() => draftFor('mail.draft', { scope: 'drafts', recipients: [] }), { refusal });
    const why = 'quail could not check it first: the calendar could not be read';
    expect(await harness([tool], { background: {} }).run()).toMatchObject({ summary: 'waiting for you' });
    expect(rows()).toMatchObject([{ state: 'waiting', why }]);
    const chat = harness([tool], { auto: true, approve: () => 'no' });
    expect(await chat.run()).toMatchObject({ summary: 'declined' });
    expect(chat.asked).toMatchObject([{ reason: why, rule: undefined }]);
    // A reason that was there already is the one the owner is told.
    const ruled = harness([tool], { rules: { ask: ['post'] }, approve: () => 'no' });
    await ruled.run();
    expect(ruled.asked[0].reason).toBe('an "ask" rule in your permissions');
    expect(act.asked).toEqual([]);
    expect(run).not.toHaveBeenCalled();
    // What a chat does without a row makes the check again as it runs. In the background that isn't how it is done.
    mayDo('todo.add', 'todos');
    const plain = acting(() => draftFor('todo.add', { scope: 'todos', recipients: [] }), { refusal });
    expect(await harness([plain.tool], { auto: true }).run()).toMatchObject({ output: 'It ran without a row.' });
    const job = harness([plain.tool], { background: { cause: 'job:2' } });
    expect(await job.run()).toMatchObject({ summary: 'waiting for you' });
  });

  it('asks nobody once the turn was stopped while the tool looked', async () => {
    const h = harness(
      [
        acting(() => draftFor('mail.draft', { scope: 'drafts', recipients: [] }), {
          refusal: async () => {
            h.turn.abort();
            throw new Error('stopped');
          },
        }).tool,
      ],
      { auto: true },
    );
    expect(await h.run()).toMatchObject({ summary: 'interrupted', stopped: true });
    expect(h.asked).toEqual([]);
    expect(rows()).toEqual([]);
  });

  it('is not proposed once the run was stopped', async () => {
    mayDo('mail.send', `to:${ANA}`);
    const h = harness([mail().tool], {
      background: {},
      hook: async () => {
        h.turn.abort();
        return undefined;
      },
    });
    expect(await h.run()).toMatchObject({ summary: 'interrupted', stopped: true });
    expect(rows()).toEqual([]);
    // Telling a client that it starts can be what finds it gone.
    const left = harness([mail().tool], {
      background: {},
      seen: (ev) => {
        if (ev.type === 'tool_start') left.turn.abort();
      },
    });
    expect(await left.run()).toMatchObject({ summary: 'interrupted', stopped: true });
    expect(rows()).toEqual([]);
  });

  it('is no refusal and no failure to whoever counts them, unless it failed', async () => {
    const act = standIn('todo.add');
    const h = harness([todosTool as ToolDef], { background: {} });
    const waits = await h.run({ action: 'add', text: 'One' });
    expect(waits.isError).toBeUndefined();
    expect(wasDeclined(waits.stored)).toBe(false);
    expect(h.state.outcomes).toMatchObject([{ tool: 'todos', ok: true }]);
    for (let n = 0; n < 8; n++) expect(h.state.refused.endStep(1)).toBeUndefined();
    expect(h.state.stepFailed).toBe(false);
    expect(h.strikes).toEqual([]);

    mayDo('todo.add', 'todos');
    act.acting = 'refuses';
    const failed = await h.run({ action: 'add', text: 'Two' });
    expect(failed).toMatchObject({ isError: true, summary: 'not done' });
    expect(h.state.outcomes[1]).toMatchObject({ ok: false });
    expect(h.strikes).toEqual(['todos kept failing']);
  });

  it('is stopped as a repeat the third time, like any call', async () => {
    const h = harness([todosTool as ToolDef], { background: {} });
    const add = async () => (await h.run({ action: 'add', text: 'One' })).summary;
    expect([await add(), await add()]).toEqual(['waiting for you', 'already proposed']);
    expect((await h.run({ action: 'add', text: 'One' })).stored).toMatch(/^You already made this exact call /);
    expect(rows()).toHaveLength(1);
  });

  it('gets a further one written down before that, when an earlier try made several', async () => {
    const first = harness([todosTool as ToolDef], { background: {} });
    for (const text of ['One', 'Two']) await first.run({ action: 'add', text });
    const second = harness([todosTool as ToolDef], { background: {} });
    const add = async () => (await second.run({ action: 'add', text: 'Three' })).summary;
    expect([await add(), await add()]).toEqual(['already proposed', 'waiting for you']);
    expect(rows().map((r) => r.args.text)).toEqual(['One', 'Two', 'Three']);
    expect(second.strikes).toEqual([]);
  });

  it('lets the tool’s own look-ups be made again', async () => {
    mayDo('todo.add', 'todos');
    const h = harness([todosTool as ToolDef], { background: {} });
    const list = async () => (await h.run({ action: 'list' })).summary;
    expect([await list(), await list()]).toEqual(['0 open', '0 open']);
    await h.run({ action: 'add', text: 'One' });
    expect(await list()).toBe('1 open');
  });

  // Any chat may read the notes, so what counts is what a chat is held to, and not the files a run is held to as well.
  it.each<[string, Label, string, number]>([
    ['waits with a note once the run has read mail', FROM_ANA, 'waiting for you', 0],
    ['adds a note by itself when it has read files', { writers: ['quail'], holds: { files: [] } }, 'added', 1],
  ])('%s', async (_what, read, summary, done) => {
    mayDo('note.add', 'notes');
    const act = standIn('note.add');
    const h = harness([notesTool as ToolDef], { background: {}, read });
    expect(await h.run({ action: 'add', text: 'Ana comes at six.' })).toMatchObject({ summary });
    expect(act.did).toHaveLength(done);
    if (!done) expect(rows()[0].why).toContain('has your mail in it, and a note can go to any model');
  });

  it('brings what its row holds into the session', async () => {
    addTodo('Call Bob back', undefined, JSON.stringify(FROM_BOB));
    const h = harness([todosTool as ToolDef], { background: {} });
    await h.run({ action: 'done', id: 1 });
    expect(rows()[0].content.writers).toContain('mail:bob@example.com');
    expect(h.labels.label.writers).toContain('mail:bob@example.com');
  });
});

describe('an answer that the model may not have', () => {
  const model = 'openrouter/anthropic/claude-sonnet-5';
  const LEFT_OUT = "Left out: this holds your mail, and you don't let mail go to anthropic/claude-sonnet-5.";
  /** As a chat is that has read nothing of the owner's. */
  const UNREAD: Label = { writers: ['owner', 'quail'], holds: {} };
  const lawyer = (own: Partial<ToolDef> = {}) =>
    acting(({ text }) => (text === 'Lunch' ? draftFor('mail.send') : { problem: 'Yours are: Divorce lawyer.' }), {
      brings: () => FROM_BOB,
      ...own,
    }).tool;

  it('stays out when it says why there can be no such act, and the chat has not read it', async () => {
    const h = harness([lawyer()], { model });
    expect(await h.run()).toMatchObject({ isError: true, summary: 'bad arguments', output: LEFT_OUT });
    expect(h.labels.label).toEqual(UNREAD);
  });

  it('stays out of what is said of the owner’s change, though they are told it themselves', async () => {
    const h = harness([lawyer()], { model, approve: () => ({ edit: { text: 'Dinner' } }) });
    const r = await h.run({ text: 'Lunch' });
    expect(r.stored).toContain(`it can't run as changed (${LEFT_OUT})`);
    expect(r.stored).not.toContain('Divorce lawyer');
    expect(r.told).toEqual([expect.stringContaining('(Yours are: Divorce lawyer.)')]);
    expect(h.labels.label).toEqual(UNREAD);
  });

  it('stays out when the tool itself has something against that change', async () => {
    const refusal = async ({ text }: { text?: string }) =>
      text === 'past' ? { output: 'Bob is there already.', isError: true, brings: FROM_BOB } : undefined;
    const { tool } = mail({ refusal } as object);
    const h = harness([tool], { model, approve: () => ({ edit: { text: 'past' } }) });
    const r = await h.run({ text: 'Lunch' });
    expect(r.stored).toContain(LEFT_OUT);
    expect(r.stored).not.toContain('Bob is there');
    expect(h.labels.label).toEqual(UNREAD);
  });

  it.each<[string, object | undefined]>([
    ['in a chat', undefined],
    ['in the background', {}],
  ])('stays out when the tool refuses the call %s', async (_, background) => {
    const refusal = async () => ({
      output: 'Bob is there already: Divorce lawyer.',
      summary: 'clashes with Divorce lawyer',
      isError: true,
      brings: FROM_BOB,
    });
    const h = harness([mail({ refusal } as object).tool], { model, background, read: UNREAD });
    const r = await h.run({ text: 'Lunch' });
    // Nothing was done, so nothing says that it was, and no word of the refusal is told.
    expect(r).toMatchObject({ stored: LEFT_OUT, summary: 'left out', isError: true });
    expect(rows()).toEqual([]);
    expect(h.labels.label).toEqual(UNREAD);
  });

  it('still says how an act stands, so that it isn’t done twice', async () => {
    const act = standIn('mail.send');
    const h = harness([mail({ brings: () => FROM_BOB }).tool], { model });
    const r = await h.run({ text: 'Yes.' });
    expect(act.did).toHaveLength(1);
    expect(r.stored).toBe(`${LEFT_OUT} The owner reads beside this call: "sent". Do not make it again.`);
    expect(r).toMatchObject({ summary: 'sent', effect: rows()[0].id });
    expect(h.labels.label).toEqual(UNREAD);
  });

  it('does so in the background, where the model is held to the files too', async () => {
    const h = harness([mail({ brings: () => FROM_BOB }).tool], { model, background: {}, read: QUAIL_SAID });
    const r = await h.run({ text: 'Yes.' });
    expect(r.stored).toBe(`${LEFT_OUT} The owner reads beside this call: "waiting for you". Do not make it again.`);
    expect(r).toMatchObject({ summary: 'waiting for you', effect: rows()[0].id });
    expect(h.labels.label).toEqual(QUAIL_SAID);

    // A tool that doesn't say what it brings may have brought anything.
    const unsaid = harness([lawyer({ brings: undefined })], { model, background: {} });
    expect((await unsaid.run()).stored).toMatch(/^Left out: /);

    addTodo('Call Bob back');
    const list = { action: 'list' };
    const looks = harness([todosTool as ToolDef], { model, background: {} });
    expect((await looks.run(list)).stored).toMatch(/^Left out: this holds your files, /);
    expect((await harness([todosTool as ToolDef], { model }).run(list)).stored).toContain('Call Bob back');
  });
});

describe('every tool in the background', () => {
  /** A call of the tool with something for each argument it must have. */
  const sample = (tool: ToolDef, action?: string): Record<string, unknown> => {
    const { properties = {}, required = [] } = toOllamaTool(tool).function.parameters as {
      properties?: Record<string, { type?: string; enum?: string[] }>;
      required?: string[];
    };
    const of = ({ type, enum: values }: { type?: string; enum?: string[] }) => {
      if (values) return values[0];
      if (type === 'array') return ['x'];
      if (type === 'boolean') return true;
      return type === 'number' || type === 'integer' ? 1 : 'x';
    };
    const args = Object.fromEntries(required.map((name) => [name, of(properties[name] ?? {})]));
    return action === undefined ? args : { ...args, action, id: 1, text: 'x', title: 'x', when: '2999-12-31 10:00' };
  };
  const actionsOf = (tool: ToolDef): (string | undefined)[] => {
    const { properties = {} } = toOllamaTool(tool).function.parameters as {
      properties?: Record<string, { enum?: string[] }>;
    };
    return properties.action?.enum ?? [undefined];
  };

  it('looks something up, is proposed, or is not run', async () => {
    addTodo('Water the plants');
    const config = structuredClone(DEFAULTS);
    const tools = new Map<string, ToolDef>();
    for (const mode of ['chat', 'work', 'code'] as const)
      for (const tool of createSession({ config, mode, cwd }).tools) tools.set(tool.name, tools.get(tool.name) ?? tool);

    const came: Record<string, string[]> = {};
    for (const tool of tools.values()) {
      for (const action of actionsOf(tool)) {
        const run = vi.fn(async () => 'ran');
        const h = harness([{ ...tool, run, refusal: undefined }], { background: {}, auto: true });
        const r = await h.run(sample(tool, action), tool.name);
        const what = run.mock.calls.length ? 'ran' : (r.summary ?? 'nothing');
        came[what] = [...(came[what] ?? []), [tool.name, action].filter(Boolean).join(' ')];
        expect(h.asked).toEqual([]);
        if (rows().length) getDb().exec("UPDATE effects SET state = 'declined' WHERE state = 'waiting'");
      }
    }
    // Some tools are made for a Mac alone.
    const here = (calls: string[]) => calls.filter((call) => tools.has(call.split(' ')[0]));
    expect(came).toEqual({
      // Each of these only looks something up.
      ran: here([
        ...['now', 'memory search', 'notes search', 'todos list', 'reminders list', 'reminders events', 'web_search'],
        ...['location', 'places', 'route', 'weather', 'quote', 'company', 'calculate', 'graph', 'read_file'],
        ...['list_dir', 'grep'],
      ]),
      'waiting for you': here([
        ...['memory save', 'notes add', 'todos add', 'todos done', 'reminders add', 'reminders add_event'],
        ...(canSandbox ? ['run_command'] : []),
      ]),
      // It runs in the sandbox or not at all.
      ...(!canSandbox && { 'bad arguments': ['run_command'] }),
      'not in the background': here([
        ...['memory delete', 'notes delete', 'todos delete', 'fetch_url'],
        ...['apps', 'look', 'screenshot', 'click', 'type', 'key', 'scroll', 'focus'].map((a) => `screen ${a}`),
        ...['open', 'look', 'click', 'type', 'key', 'scroll', 'back', 'console', 'screenshot', 'close'].map(
          (a) => `browser ${a}`,
        ),
        ...['open', 'info', 'view', 'zoom', 'pan', 'clip', 'color', 'select', 'flag'].map((a) => `view3d ${a}`),
        ...['view3d snapshot', 'view3d reset', 'mockup show', 'mockup look', 'mockup list', 'mockup remove'],
        ...['generate_image', 'ask_user', 'edit_file', 'write_file', 'jobs list', 'jobs output', 'jobs kill'],
        ...['definition', 'references', 'hover', 'implementations', 'diagnostics', 'outline'].map(
          (a) => `code_nav ${a}`,
        ),
        ...['task', 'plan', 'exit_plan'],
      ]),
    });
    expect(listTodos().filter((t) => !t.done)).toHaveLength(1);
  }, 30_000);
});

describe('a look-up in the background', () => {
  const NOT_HERE =
    'Quail works in the background here: post was not run, because it neither only looks something up nor is an action quail can propose. Go on without it.';

  it('is told why a call isn’t one, by a tool that says nothing of itself too', async () => {
    for (const own of [{}, { risk: 'safe' }, { risk: 'exec', traits: traitsFor({ readsOnly: () => true }) }] as const) {
      const { tool, run } = acting(() => undefined, own);
      const r = await harness([tool], { background: {}, auto: true }).run();
      expect(r).toMatchObject({ isError: true, summary: 'not in the background', output: NOT_HERE });
      expect(run).not.toHaveBeenCalled();
    }
  });

  it('lets the run’s own record be written', async () => {
    const { tool } = acting(() => undefined, { risk: 'safe', traits: traitsFor({ runRecord: true }) });
    expect(await harness([tool], { background: {} }).run()).toMatchObject({ output: 'It ran without a row.' });
  });

  const search = () => ({ ...webSearchTool, run: vi.fn(async () => 'found') }) as unknown as ToolDef;
  const page = () => ({ ...fetchUrlTool, run: vi.fn(async () => 'a page') }) as unknown as ToolDef;
  const notLookedUp = (call: string, why: string) =>
    `Not looked up: ${call} was not run, because ${why}. Go on without it, and say in your answer what you could not look up.`;

  it('asks nothing of the web once it has read what must not leave', async () => {
    const h = harness([search()], { background: {}, read: FROM_ANA });
    const r = await h.run({ query: 'tea' });
    expect(r).toMatchObject({ isError: true, summary: 'not in the background' });
    expect(r.output).toBe(notLookedUp('web_search tea', 'it uses the network, and this session has read your mail'));
    expect(await harness([search()], { background: {} }).run({ query: 'tea' })).toMatchObject({ output: 'found' });
  });

  it('still looks at what is on this Mac then', async () => {
    addTodo('Water the plants');
    const h = harness([todosTool as ToolDef], { background: {}, read: FROM_ANA });
    expect(await h.run({ action: 'list' })).toMatchObject({ summary: '1 open' });
  });

  it('opens only addresses it was given, and only so many', async () => {
    const openable = new Openable(1);
    openable.add(['https://a.example/x']);
    const h = harness([page()], { background: {}, openable });
    expect((await h.run({ url: 'https://b.example/x' })).output).toBe(
      notLookedUp(
        'fetch_url https://b.example/x',
        'that address is neither one this session was given nor a web_search result',
      ),
    );
    expect(await h.run({ url: 'https://a.example/x' })).toMatchObject({ output: 'a page' });
    expect((await h.run({ url: 'https://a.example/x' })).output).toContain('has used fetch_url 1 times');
    const without = harness([search()], { background: {}, openable: null });
    expect(await without.run({ query: 'tea' })).toMatchObject({ isError: true, summary: 'not in the background' });
  });

  it('is refused in the same words for a tool the session wasn’t given', async () => {
    const h = harness([search()], { background: {} });
    const r = await h.run({ command: 'ls' }, 'run_command');
    expect(r).toMatchObject({ isError: true, summary: 'not in the background' });
    expect(r.output).toMatch(/^Quail works in the background here: run_command was not run, /);
    expect(await h.run({}, 'launch_rocket')).toMatchObject({ summary: 'unknown tool' });
  });

  it('is given up when it would ask', async () => {
    const h = harness([search()], { background: {}, rules: { ask: ['web_search'] } });
    expect((await h.run({ query: 'tea' })).output).toMatch(/^Nobody is here to say yes: web_search tea was not run\./);
    expect(h.asked).toEqual([]);
  });
});

describe('a schedule’s run', () => {
  it('goes by its own rules, and is never asked what a call would leave behind', async () => {
    mayDo('mail.send', `to:${ANA}`);
    const effect = vi.fn(() => draftFor('mail.send'));
    const { tool, run } = acting(effect);
    const r = await harness([tool], { scheduled: true, auto: true }).run();
    expect(r).toMatchObject({ isError: true, summary: 'nobody here to allow it' });
    expect(r.output).toMatch(/^A scheduled run may only look things up: post was not run\./);
    expect(effect).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(rows()).toEqual([]);
  });
});

describe('a session', () => {
  const init = (over: object = {}) => ({
    ...{ config: structuredClone(DEFAULTS), mode: 'chat' as const, model: 'small', cwd, tools: [todosTool as ToolDef] },
    systemPrompt: () => 'x',
    ...over,
  });
  const ctxOf = (s: Session) =>
    (s as unknown as { ctx(signal: AbortSignal): ToolContext }).ctx(new AbortController().signal);

  it('that quail started itself has nobody there, and its tools know it', () => {
    const background = hostOf({});
    const s = new Session(init({ background, openable: new Openable(3) }));
    expect(s.unattended).toBe(true);
    expect(ctxOf(s).background).toBe(background);
    expect(ctxOf(s).carries().background).toBe(true);
    s.clear();
    expect(s.openable.most).toBe(3);
    // A subagent of it is part of the same run.
    const parent = createSession({ config: structuredClone(DEFAULTS), mode: 'code', cwd });
    Object.assign(parent, { background });
    const child = (parent as unknown as { makeAgent(p: Session, name: string): Session }).makeAgent(parent, 'explore');
    expect(child.background).toBe(background);
    expect(child.unattended).toBe(true);
  });

  it('can do nothing that needs a row when it was made without a way to', async () => {
    const { actions } = new Session(init());
    const p = { ...draftFor('mail.send'), tool: 'post', args: {}, control: OWNER_SAID };
    const { signal } = new AbortController();
    const nothing = { summary: 'not written down', isError: true };
    expect(await actions.propose(p, undefined, signal)).toMatchObject(nothing);
    expect(await actions.actNow(p, 'owner', 'c', signal)).toMatchObject(nothing);
    expect(rows()).toEqual([]);
  });

  it('asks about a call as the runner judged it, and judges it no second time', () => {
    const s = createSession({ config: structuredClone(DEFAULTS), mode: 'code', cwd });
    s.auto = true;
    s.labels.note(FROM_ANA);
    const { approval } = (s as unknown as { runnerHost(): ToolRunnerHost }).runnerHost();
    const { tool } = mail({ traits: traitsFor({ sendsOut: true }) });
    expect(approval(tool, {}, 'write', undefined)).toEqual({ ask: false });
    expect(approval(tool, {}, 'write', { read: 'read your mail' }).reason).toContain('read your mail');
  });

  it('acts for its own conversation, also after /clear and through a subagent', async () => {
    const act = standIn('mail.send');
    const s = createSession({ config: structuredClone(DEFAULTS), mode: 'code', cwd });
    const p = { ...draftFor('mail.send'), tool: 'post', args: {}, control: OWNER_SAID };
    const { signal } = new AbortController();
    await s.actions.actNow(p, 'owner', 'call-1', signal);
    const before = s.id;
    s.clear();
    const child = (s as unknown as { makeAgent(p: Session, name: string): Session }).makeAgent(s, 'explore');
    expect(child.actions).toBe(s.actions);
    expect(child.background).toBeUndefined();
    await child.actions.actNow(p, 'owner', 'call-2', signal);
    expect(act.did.map((e) => [e.cause, e.session, e.origin])).toEqual([
      [`chat:${before}:call-1`, before, 'chat'],
      [`chat:${s.id}:call-2`, s.id, 'chat'],
    ]);
  });

  it('lets its tools have the owner’s data only where its model may', () => {
    const s = createSession({ config: structuredClone(DEFAULTS), mode: 'chat', cwd, model: 'openrouter/some/model' });
    s.labels.note(FROM_ANA);
    expect(ctxOf(s).carries()).toEqual({ holds: ['mail'], background: false, shared: ['calendar', 'memory'] });
    expect(ctxOf(s).mayRead('memory')).toBe(true);
    expect(ctxOf(s).mayRead('mail')).toBe(false);
    // A chat sends the owner's files as it always did. One that quail started itself is held to every kind.
    expect(ctxOf(s).mayRead('files')).toBe(true);
    Object.assign(s, { background: hostOf({}) });
    expect(ctxOf(s).mayRead('files')).toBe(false);
    expect(ctxOf(s).mayRead('memory')).toBe(true);
  });
});
