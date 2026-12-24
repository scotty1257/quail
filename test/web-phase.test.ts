import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { verbAt } from '../src/art/motion';
import type { Block } from '../src/interaction/blocks';
import type { Connection, EventFrame, Follower } from '../web/src/connection';
import {
  BUSY_HOLD_MS,
  HATCH_AFTER_MS,
  hatchKey,
  hatchOnScreen,
  type Phase,
  phaseOf,
  type Shown,
} from '../web/src/phase';
import { applyFrame, type ConversationState, Conversations, emptyConversation, withPhase } from '../web/src/store';
import { Conversation } from '../web/src/views/Conversation';

/** A frame body: an agent event or a controller line. */
type Body = { event: object } | { controller: object };

const started = (turnId = 't1'): Body => ({ controller: { kind: 'turn.started', turnId, input: 'What is a covey?' } });
const ended = (turnId = 't1', outcome = 'done'): Body => ({ controller: { kind: 'turn.ended', turnId, outcome } });
const request: Body = { event: { type: 'request', promptTokens: 100, newTokens: 10 } };
const thinking: Body = { event: { type: 'thinking', text: 'hm' } };
const call = { id: 'c1', name: 'web_search', label: 'quail', risk: 'safe' };
const toolStart: Body = { event: { type: 'tool_start', ...call } };
const toolEnd: Body = { event: { type: 'tool_end', ...call, result: { output: '', summary: '5 results' }, ms: 3 } };
const text = (words: string): Body => ({ event: { type: 'text', text: words } });
/** The model's finished message: its words, and the tools it called. */
const reply = (content: string, tools: string[] = []): Body => ({
  event: {
    type: 'assistant',
    message: { role: 'assistant', content, tool_calls: tools.map((name) => ({ function: { name, arguments: {} } })) },
    stats: {},
  },
});
const asked = (decisionId = 'd1'): Body => ({
  controller: {
    kind: 'approval.requested',
    decisionId,
    tool: 'run_command',
    label: 'npm test',
    risk: 'exec',
    choices: ['yes', 'no'],
  },
});
const answered = (decisionId = 'd1'): Body => ({
  controller: { kind: 'approval.answered', decisionId, answer: 'yes' },
});
const status = (busy?: boolean): Body => ({
  controller: { kind: 'status.changed', mode: 'code', model: 'm', auto: false, planMode: false, busy },
});

/**
 * Folds frames into a conversation the page has caught up with, each at its own time on the page clock: a body alone
 * arrives a second after the one before it, `[body, time]` at that time.
 */
function fold(
  steps: (Body | [Body, number])[],
  o: { mode?: 'work' | 'chat' | 'code'; session?: string; from?: ConversationState } = {},
): ConversationState {
  let s = o.from ?? { ...emptyConversation({ mode: o.mode ?? 'work' }), caughtUp: true };
  let time = 0;
  for (const step of steps) {
    const [body, at] = Array.isArray(step) ? step : [step, time + 1000];
    time = at;
    const frame = { kind: 'event', sessionId: o.session ?? 's1', seq: s.lastSeq + 1, ...body } as EventFrame;
    s = applyFrame(s, frame, time);
  }
  return s;
}
const phase = (steps: (Body | [Body, number])[], o: Parameters<typeof fold>[1] = {}): Phase => fold(steps, o).phase;
const busyLine = (p: Phase) => ('busyLine' in p ? p.busyLine : undefined);
/** What the busy line does: shown, held back, or hidden. */
const line = (p: Phase) => {
  const l = busyLine(p);
  return l === undefined ? 'hidden' : l.held ? 'held' : 'shown';
};
const hatch = (p: Phase) => (p.kind === 'idle' ? p.hatch : undefined);

describe('the phase of a conversation', () => {
  it('is idle before a turn and after it', () => {
    expect(emptyConversation().phase).toEqual({ kind: 'idle' });
    expect(phase([]).kind).toBe('idle');
    expect(phase([started(), reply('A small flock.'), ended()]).kind).toBe('idle');
  });

  it('waits for the first token from a request until the model sends something back, or the turn ends', () => {
    expect(phase([started(), request]).kind).toBe('first-token');
    expect(phase([started(), request, thinking]).kind).toBe('working');
    expect(phase([started(), request, text('A')]).kind).toBe('working');
    expect(phase([started(), request, ended('t1', 'interrupted')]).kind).toBe('idle');
  });

  it('waits on the owner while an approval has no answer, and works again once it has one', () => {
    expect(phase([started(), toolStart, asked()]).kind).toBe('owner');
    expect(phase([started(), toolStart, asked(), answered()]).kind).toBe('working');
    // A model request out does not change that: quail is waiting for the owner.
    expect(phase([started(), request, asked()]).kind).toBe('owner');
  });

  it('works while a command holds the conversation (/compact)', () => {
    expect(phase([status(true)]).kind).toBe('working');
    expect(phase([status(true), status(false)]).kind).toBe('idle');
  });
});

describe('the busy line', () => {
  it('shows while quail waits for the first token, thinks or runs a tool', () => {
    expect(line(phase([request]))).toBe('hidden'); // no turn runs
    expect(line(phase([started(), request]))).toBe('shown');
    expect(line(phase([started()]))).toBe('shown');
    expect(line(phase([started(), request, thinking]))).toBe('shown');
    expect(line(phase([started(), request, thinking, toolStart]))).toBe('shown');
  });

  it('hides while the answer is receiving text: the words arriving already say quail is working', () => {
    expect(line(phase([started(), request, text('A covey is')]))).toBe('hidden');
    expect(line(phase([started(), request, thinking, toolStart, toolEnd, request, text('A covey is')]))).toBe('hidden');
  });

  it('is held back once the answer is complete: the turn usually ends at once, and a flash under it helps nobody', () => {
    expect(line(phase([started(), request, text('A covey is'), reply('A covey is a small flock.')]))).toBe('held');
  });

  it('holds for a moment only: a Stop hook or a check that runs after the answer must not look idle', () => {
    // Nothing is sent while a hook runs, so time is all the page has to go on.
    expect(BUSY_HOLD_MS).toBeGreaterThanOrEqual(300);
    expect(BUSY_HOLD_MS).toBeLessThanOrEqual(1000);
  });

  it('shows again once the text is complete and it called tools: the turn goes on', () => {
    const aside = [started(), request, text('Let me look.'), reply('Let me look.', ['web_search'])];
    expect(line(phase(aside))).toBe('shown');
    expect(line(phase([...aside, toolStart]))).toBe('shown');
  });

  it('shows again when the turn asks the model once more after an answer (a check sent it back)', () => {
    expect(line(phase([started(), request, reply('Done.'), request]))).toBe('shown');
  });

  it('still shows for an answer block with no words yet', () => {
    expect(line(phase([started(), request, text(' \n')]))).toBe('shown');
  });

  it('never shows when no turn runs, or while an approval waits for the owner', () => {
    expect(line(phase([started(), thinking, ended()]))).toBe('hidden');
    expect(line(phase([started(), request, ended('t1', 'interrupted')]))).toBe('hidden');
    expect(line(phase([started(), toolStart, asked()]))).toBe('hidden');
    expect(line(phase([started(), reply('Done.'), ended()]))).toBe('hidden');
  });

  it('hides while an activity line is running (chat, ask and code): that line moves, and one moving line is enough', () => {
    const chat = { mode: 'chat' as const };
    expect(line(phase([started(), request, thinking], chat))).toBe('hidden');
    expect(line(phase([started(), request, thinking, toolStart], chat))).toBe('hidden');
    // Also between steps, when a new model request is out: the line says "Thinking…" then.
    expect(line(phase([started(), request, thinking, toolStart, toolEnd, request], chat))).toBe('hidden');
    // Code folds as chat does; work folds nothing, so there the busy line is what moves.
    expect(line(phase([started(), request, thinking], { mode: 'code' }))).toBe('hidden');
    expect(line(phase([started(), request, thinking]))).toBe('shown');
  });

  it('still shows before the first step of a folded turn, when no line exists yet', () => {
    expect(line(phase([started(), request], { mode: 'chat' }))).toBe('shown');
    expect(line(phase([started()], { mode: 'chat' }))).toBe('shown');
  });

  it("comes back once a folded turn's answer is complete, when the activity line has stopped running", () => {
    const folded = [started(), request, toolStart, toolEnd, request, text('The count'), reply('The count is 12.')];
    expect(line(phase(folded, { mode: 'chat' }))).toBe('held');
  });

  it('starts the first turn of different conversations on different words, never always the same one', () => {
    // The bug: the word was chosen by the turn count alone, so every conversation's first turn said "Foraging".
    const seed = (session: string) => busyLine(phase([started()], { session }))?.seed ?? -1;
    const firsts = new Set(['s-1', 's-2', 's-3', 's-4', 's-5', 's-6', 's-7', 's-8'].map((id) => verbAt(seed(id), 0)));
    expect(firsts.size).toBeGreaterThanOrEqual(5);
  });

  it('keeps a turn on the same word across redraws, and gives the next turn another', () => {
    const first = busyLine(phase([started()]))?.seed;
    expect(busyLine(phase([started(), request, thinking]))?.seed).toBe(first);
    const second = busyLine(phase([started(), reply('Done.'), ended(), started('t2')]))?.seed;
    expect(verbAt(second ?? -1, 0)).not.toBe(verbAt(first ?? -1, 0));
    expect(Number.isInteger(first)).toBe(true);
    expect(first).toBeGreaterThanOrEqual(0);
  });
});

/** A turn that runs a tool and answers, started at 1 s and ended `ms` later. */
const longTurn = (ms = HATCH_AFTER_MS + 1, outcome = 'done', turnId = 't1'): [Body, number][] => [
  [started(turnId), 1000],
  [request, 1100],
  [toolStart, 1200],
  [toolEnd, 1300],
  [reply('Done.'), 1400],
  [ended(turnId, outcome), 1000 + ms],
];

describe('the hatch', () => {
  it('hatches after a long turn that ran a tool, saying how long it ran', () => {
    expect(hatch(phase(longTurn(41_000)))).toEqual({ turnId: 't1', seconds: 41 });
  });

  it('does not hatch a quick turn', () => {
    expect(hatch(phase(longTurn(19_000)))).toBeUndefined();
    expect(hatch(phase(longTurn(HATCH_AFTER_MS)))).toBeUndefined();
  });

  it('does not hatch a turn with no tool, or one whose tool belongs to another turn', () => {
    expect(hatch(phase([[started(), 0], reply('Done.'), [ended(), 40_000]]))).toBeUndefined();
    const earlier = fold(longTurn(1000, 'done', 't0'));
    expect(hatch(fold([[started(), 5000], reply('Done.'), [ended(), 50_000]], { from: earlier }).phase)).toBe(
      undefined,
    );
  });

  it('does not hatch a turn that failed or was stopped', () => {
    for (const outcome of ['error', 'interrupted']) expect(hatch(phase(longTurn(41_000, outcome)))).toBeUndefined();
  });

  it('does not hatch a turn that ended on an approval nobody answered', () => {
    for (const outcome of ['done', 'interrupted']) {
      expect(hatch(phase([[started(), 0], toolStart, asked(), [ended('t1', outcome), 40_000]]))).toBeUndefined();
    }
  });

  it('does not hatch before the answer has words, or when a tool call comes after it', () => {
    expect(hatch(phase([[started(), 0], toolStart, toolEnd, text('  '), [ended(), 40_000]]))).toBeUndefined();
    expect(hatch(phase([[started(), 0], reply('Done.'), toolStart, toolEnd, [ended(), 40_000]]))).toBeUndefined();
  });

  it('does not hatch while the answer still streams', () => {
    // A turn.ended closes a streaming answer, so only a phase worked out from such a transcript can show it.
    const blocks: Block[] = [
      { id: 'c', kind: 'tool', turnId: 't1', callId: 'c1', name: 'read_file', label: 'a.ts', state: 'done' },
      { id: 'a', kind: 'assistant', turnId: 't1', text: 'Done.', streaming: true, toolCalls: [] },
    ];
    const watched = { turnId: 't1', startedAt: 0, endedAt: 40_000 };
    const base = { sessionId: 's1', busy: false, mode: 'code', awaiting: false, caughtUp: true, turn: watched };
    const done = { turnId: 't1', outcome: 'done' };
    expect(phaseOf({ ...base, blocks, ended: done })).toEqual({ kind: 'idle', turn: watched });
    const finished = blocks.with(1, { ...blocks[1], streaming: false } as Block);
    expect(phaseOf({ ...base, blocks: finished, ended: done })).toMatchObject({ hatch: { seconds: 40 } });
  });

  it('names a turn by its conversation too, so a turn id another conversation shares is not taken for it', () => {
    expect(hatchKey('a', 't3')).not.toBe(hatchKey('b', 't3'));
    expect(hatchKey('a', 't3')).toBe(hatchKey('a', 't3'));
  });
});

describe('the turn the page watched', () => {
  it('times a turn the page saw start and end', () => {
    expect(phase([[started(), 1000], toolStart, [ended(), 31_000]]).turn).toEqual({
      turnId: 't1',
      startedAt: 1000,
      endedAt: 31_000,
    });
  });

  it('does nothing for a turn.ended with no live start: a conversation opened already finished', () => {
    expect(phase([[ended(), 5000]]).turn).toBeUndefined();
  });

  it('does nothing for a turn the page joined part way, which ends while it is busy from the first look', () => {
    const joined = { ...emptyConversation({ mode: 'code', busy: true }), caughtUp: true };
    const p = fold(
      [
        [toolStart, 0],
        [reply('Done.'), 1000],
        [ended(), 30_000],
      ],
      { from: joined },
    ).phase;
    expect(p.turn).toBeUndefined();
    expect(hatch(p)).toBeUndefined();
  });

  it('clears the last turn when the next one starts', () => {
    const p = phase([
      [started(), 1000],
      [ended(), 31_000],
      [started('t2'), 40_000],
    ]);
    expect(p.turn).toEqual({ turnId: 't2', startedAt: 40_000 });
  });

  it('does not take a command that holds the conversation (/compact) for a turn, and drops the hatch before it', () => {
    const after = fold(longTurn(41_000));
    expect(hatch(after.phase)).toBeDefined();
    const compacted = fold(
      [
        [status(true), 50_000],
        [status(false), 90_000],
      ],
      { from: after },
    ).phase;
    expect(compacted.turn).toBeUndefined();
    expect(hatch(compacted)).toBeUndefined();
  });

  it('forgets the turn when the transcript is rebuilt', () => {
    const live = fold([[started(), 1000]]);
    expect(fold([[{ controller: { kind: 'transcript.reset' } }, 2000]], { from: live }).phase.turn).toBeUndefined();
  });

  it('takes no start while the page is catching up: a turn.started in a replay is not one it saw start', () => {
    const replaying = fold([[started(), 1000]], { from: emptyConversation({ mode: 'code' }) });
    expect(replaying.phase.turn).toBeUndefined();
    const caughtUp = withPhase({ ...replaying, caughtUp: true }, 's1');
    const p = fold([toolStart, reply('Done.'), [ended(), 40_000]], { from: caughtUp }).phase;
    expect(p.turn).toBeUndefined();
    expect(hatch(p)).toBeUndefined();
  });

  it('forgets a turn when the page falls behind, so a turn a reconnect cut into never hatches', () => {
    const live = fold([[started(), 1000]]);
    const behind = withPhase({ ...live, caughtUp: false }, 's1');
    expect(behind.phase.turn).toBeUndefined();
    const again = withPhase({ ...behind, caughtUp: true }, 's1');
    expect(fold([[ended(), 40_000]], { from: again }).phase.turn).toBeUndefined();
  });
});

describe('the phase through the store', () => {
  /** A store on a connection whose frames, attach replies and fence answers the test gives, on the test's clock. */
  async function store() {
    const deliver: ((f: EventFrame) => void)[] = [];
    const followers = new Map<string, Follower>();
    const fences: (() => void)[] = [];
    const connection = {
      onState: () => () => {},
      onSaved: () => () => {},
      onEvent: (fn: (f: EventFrame) => void) => {
        deliver.push(fn);
        return () => {};
      },
      follow: (id: string, follower: Follower) => {
        followers.set(id, follower);
        return () => {};
      },
      request: (method: string) =>
        method === 'session.snapshot'
          ? new Promise((resolve) => fences.push(() => resolve({})))
          : Promise.resolve({ sessionId: 's1', mode: 'code', busy: false }),
    } as unknown as Connection;
    let time = 0;
    const conversations = new Conversations(connection, () => time);
    const id = await conversations.open({ cwd: '/p', mode: 'code' });
    const fence = async () => {
      fences.shift()?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    let seq = 0;
    const frame = (body: Body, at: number) => {
      time = at;
      seq++;
      for (const fn of deliver) fn({ kind: 'event', sessionId: id, seq, turnId: 't1', ...body } as EventFrame);
    };
    return {
      phase: () => conversations.get(id)?.phase,
      caughtUp: () => conversations.caughtUp(id),
      fence,
      frame,
      attached: (r: Record<string, unknown>) => followers.get(id)?.attached(r),
    };
  }

  it('hatches a turn the page watched run live, timed by its clock', async () => {
    const page = await store();
    await page.fence();
    for (const [body, at] of longTurn(41_000)) page.frame(body, at);
    expect(hatch(page.phase() as Phase)).toEqual({ turnId: 't1', seconds: 41 });
  });

  it("hatches nothing when the attach reply's busy:false and the replayed turn.ended arrive together", async () => {
    const page = await store();
    await page.fence();
    page.frame(started(), 1000);
    expect(page.phase()?.turn).toEqual({ turnId: 't1', startedAt: 1000 });
    // The socket drops; the turn runs a tool and ends while the page is away. The reconnect's attach reply says quail
    // is idle and the frames the page missed follow straight after it.
    page.attached({ busy: false });
    const late = 1000 + HATCH_AFTER_MS + 5000;
    for (const body of [toolStart, toolEnd, reply('Done.'), ended()]) page.frame(body, late);
    expect(page.caughtUp()).toBe(false);
    expect(page.phase()?.turn).toBeUndefined();
    // Once the replay is all in, the turn is still not one the page watched end.
    await page.fence();
    expect(page.caughtUp()).toBe(true);
    expect(page.phase()).toEqual({ kind: 'idle' });
  });

  it('forgets a start when a reconnect rebuilds the conversation from a replay, however far apart its frames fall', async () => {
    const page = await store();
    await page.fence();
    page.frame(started(), 1000);
    page.attached({ reset: true, busy: true });
    expect(page.phase()?.turn).toBeUndefined();
    // The replayed start and end land more than HATCH_AFTER_MS apart on the page clock, as if it had waited for them.
    page.frame(started(), 2000);
    for (const body of [toolStart, toolEnd, reply('Done.')]) page.frame(body, 2100);
    page.frame(ended(), 2000 + HATCH_AFTER_MS + 5000);
    await page.fence();
    expect(page.phase()).toEqual({ kind: 'idle' });
  });
});

describe('the hatch on the page', () => {
  const connection = {
    onEvent: () => () => {},
    request: () => new Promise(() => {}),
    engineVersion: '0.4.0',
  } as unknown as Connection;
  const page = (state: ConversationState) => {
    const conversations = { subscribe: () => () => {}, get: () => state, resets: () => 0 } as unknown as Conversations;
    return renderToStaticMarkup(createElement(Conversation, { connection, conversations, sessionId: 's1' }));
  };

  it('shows the busy line the phase gives', () => {
    expect(page(fold([started()]))).toContain('busy-line');
    expect(page(fold([started(), request, text('A covey is')]))).not.toContain('busy-line');
  });

  it("draws the busy line in the running turn, from the moment the owner's message is in", () => {
    // Nothing of quail's has come yet: the turn is the busy line alone, after the message.
    const sent = page(fold([started()]));
    const message = sent.indexOf('data-message="');
    expect(message).toBeGreaterThan(-1);
    const alone = '<li class="turn-band"><ol class="turn-rows"><li class="turn-tail"><p class="busy-line"';
    expect(sent.indexOf(alone)).toBeGreaterThan(message);
    // Once a step is in, the line is the turn's last row, after it and still inside the turn.
    const working = page(fold([started(), request, toolStart]));
    const turn = working.slice(working.indexOf('<li class="turn-band">'));
    expect(turn.indexOf('data-kind="tool"')).toBeGreaterThan(-1);
    expect(turn.indexOf('data-kind="tool"')).toBeLessThan(turn.indexOf('<li class="turn-tail"><p class="busy-line"'));
    expect(working.split('class="busy-line"')).toHaveLength(2);
  });

  it('hatches nothing for a turn that was over when the page began showing the conversation', () => {
    // The store watched it run while another conversation was on screen; opening or switching to this one is not
    // watching it.
    const finished = fold(longTurn(41_000));
    expect(hatch(finished.phase)).toBeDefined();
    expect(page(finished)).not.toContain('done-line');
  });

  /** The page's renders of one conversation's phases in turn, as Conversation calls hatchOnScreen. */
  const renders = (looks: { sessionId: string; phase: Phase; dropped?: string }[]) => {
    let shown: Shown | undefined;
    return looks.map((look) => {
      const out = hatchOnScreen({ ...look, shown, dropped: look.dropped });
      shown = out.shown;
      return out.hatch;
    });
  };

  it('hatches a long turn that starts and ends while the conversation is on screen', () => {
    const before = fold([]);
    const running = fold(longTurn(41_000).slice(0, 3), { from: before });
    const over = fold(longTurn(41_000).slice(3), { from: running });
    const [, , shownHatch] = renders([
      { sessionId: 's1', phase: before.phase },
      { sessionId: 's1', phase: running.phase },
      { sessionId: 's1', phase: over.phase },
    ]);
    expect(shownHatch).toEqual({ turnId: 't1', seconds: 41, key: hatchKey('s1', 't1') });
  });

  it('hatches once: a hatch the page dropped does not come back', () => {
    const over = fold(longTurn(41_000)).phase;
    const [, again] = renders([
      { sessionId: 's1', phase: fold([]).phase },
      { sessionId: 's1', phase: over, dropped: hatchKey('s1', 't1') },
    ]);
    expect(again).toBeUndefined();
  });

  it('hatches nothing for a turn watched while another conversation was on screen, when the page switches to it', () => {
    const elsewhere = fold(longTurn(41_000), { session: 's2' }).phase;
    const running = fold(longTurn(41_000, 'done', 't1').slice(0, 3), { session: 's2' }).phase;
    // On s1 first, then switching to s2 whose turn the store already watched: over, or still running and ending later.
    expect(
      renders([
        { sessionId: 's1', phase: fold([]).phase },
        { sessionId: 's2', phase: elsewhere },
      ])[1],
    ).toBe(undefined);
    const later = renders([
      { sessionId: 's1', phase: fold([]).phase },
      { sessionId: 's2', phase: running },
      { sessionId: 's2', phase: elsewhere },
    ]);
    expect(later[2]).toBeUndefined();
    // A new turn on s2 after the switch is one the page watched, so it hatches.
    const next = fold([[started('t2'), 50_000], toolStart, toolEnd, reply('Done.'), [ended('t2'), 90_000]], {
      session: 's2',
      from: fold(longTurn(41_000), { session: 's2' }),
    }).phase;
    const watched = renders([
      { sessionId: 's1', phase: fold([]).phase },
      { sessionId: 's2', phase: elsewhere },
      { sessionId: 's2', phase: next },
    ]);
    expect(watched[2]?.key).toBe(hatchKey('s2', 't2'));
  });
});
