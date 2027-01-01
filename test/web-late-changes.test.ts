import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CAPABILITIES, MAX_FRAME_BYTES, PROTOCOL } from '../src/engine/protocol';
import { type Method, methodSchemas } from '../src/engine/protocol/intents';
import type { ListCard } from '../src/interaction/card';
import { Connection, untilAnswered, type WebSocketLike } from '../web/src/connection';
import { LATE } from '../web/src/late';
import { sessionMockupSource } from '../web/src/mockup/link';
import { sendPicture } from '../web/src/pictureanswer';
import { sendStop } from '../web/src/stop';
import { ticksOf, tickTodo } from '../web/src/ticks';
import { sessionViewerSource } from '../web/src/viewer/link';

/*
 * What becomes of a request made while the connection is away (web/src/late.ts): the page holds it, and the engine
 * may be back a second later or when the laptop is opened the next morning.
 */

const READY = JSON.stringify({
  kind: 'ready',
  protocol: { major: PROTOCOL.major, minor: PROTOCOL.minor },
  engine: { version: 'test' },
  capabilities: [...CAPABILITIES],
  limits: { maxFrameBytes: MAX_FRAME_BYTES },
});

/** The clock moves by hand: a timer stands still while the machine sleeps, and the page must not count on one. */
let slept = 0;
beforeEach(() => {
  slept = 0;
  const real = Date.now;
  vi.spyOn(Date, 'now').mockImplementation(() => real() + slept);
});
afterEach(() => vi.restoreAllMocks());

/** A page whose connection is away: `back(ms)` brings it back after that long. No request is answered by itself. */
function away() {
  const sockets: WebSocketLike[] = [];
  const retries: (() => void)[] = [];
  const asked: { requestId: string; method: string; params: unknown }[] = [];
  const connection = new Connection({
    url: 'wss://quail.example/ws',
    socket: () => {
      const socket: WebSocketLike = {
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send: (text) => {
          const frame = JSON.parse(text);
          if (frame.kind === 'request')
            asked.push({ requestId: frame.requestId, method: frame.method, params: frame.params });
        },
        close() {},
      };
      sockets.push(socket);
      return socket;
    },
    schedule: (_ms, fn) => retries.push(fn),
  });
  const opens = () => {
    sockets.at(-1)?.onopen?.();
    sockets.at(-1)?.onmessage?.({ data: READY });
  };
  const signIn = () => {
    connection.connect();
    opens();
  };
  signIn();
  sockets[0].onclose?.({ code: 1006 });
  return {
    connection,
    signIn,
    methods: () => asked.map((a) => a.method),
    /** The engine refuses every request it was sent. */
    refuseAll: () => {
      for (const { requestId } of asked) {
        const error = { code: 'notFound', message: 'No such piece.' };
        sockets.at(-1)?.onmessage?.({ data: JSON.stringify({ kind: 'reply', requestId, ok: false, error }) });
      }
    },
    drop: () => sockets.at(-1)?.onclose?.({ code: 1006 }),
    /** The engine answers the first request it was sent. */
    answer: (result: unknown) =>
      sockets.at(-1)?.onmessage?.({
        data: JSON.stringify({ kind: 'reply', requestId: asked[0].requestId, ok: true, result }),
      }),
    back: (ms: number) => {
      slept += ms;
      retries.pop()?.();
      opens();
    },
  };
}

type Page = ReturnType<typeof away>;
/** Asks for a method without its params, which the connection does not read. */
const ask = ({ connection }: Page, method: Method, params: unknown = {}) =>
  (connection.request as (method: Method, params: unknown) => Promise<unknown>)(method, params);
/** The error a request has failed with by now, or undefined while it waits. */
async function failedWith(asked: Promise<unknown>) {
  let error: { code?: string; message: string } | undefined;
  asked.catch((e) => {
    error = e;
  });
  await new Promise((r) => setTimeout(r, 0));
  return error;
}

const late = (notDone: string, again: string) =>
  `The connection was away for more than a minute, so Quail did not ${notDone}. ${again} if you still want to.`;

/** The changes that are sent within a minute of the press or not at all, with what the owner reads then. */
const PRESSES: Partial<Record<Method, string>> = {
  'session.close': late('close the conversation', 'Close it again'),
  'session.revise': late('change the conversation', 'Do it again'),
  'session.setAuto': late('change auto mode', 'Change it again'),
  'queue.recall': late('take the message out of the queue', 'Do it again'),
  'queue.send': late('send the queued message', 'Press Send again'),
  'command.invoke': late('run the command', 'Do it again'),
  'sessions.rename': late('rename the conversation', 'Rename it again'),
  'sessions.pin': late('pin or unpin the conversation', 'Do it again'),
  'sessions.seen': late('note that you have seen the reply', 'Open the conversation again'),
  'sessions.delete': late('go on with the delete', 'Press Delete again'),
  'memory.add': late('add the fact', 'Add it again'),
  'memory.forget': late('forget the fact', 'Press Forget again'),
  'memory.restore': late('bring the fact back', 'Do it again'),
  'memory.undo': late('undo the last change', 'Press Undo last change again'),
  'todos.set': late('change the todo', 'Press its box again'),
  'config.set': late('change the setting', 'Change it again'),
  'thinking.set': late('change the thinking level', 'Pick it again'),
  'tune.set': late('change the value', 'Change it again'),
  'tune.reload': late('reload the model', 'Press Reload model again'),
  'models.unload': late('unload the model', 'Press Unload again'),
  'projects.pin': late('pin or unpin the project', 'Do it again'),
  'projects.egg': late('save the egg', 'Press Save again'),
  'projects.remove': late('remove the project', 'Press Remove again'),
  'extensions.skill.save': late('save the skill', 'Press Save again'),
  'extensions.skill.delete': late('delete the skill', 'Press Delete again'),
  'extensions.mcp.save': late('save the server', 'Press Save again'),
  'extensions.mcp.remove': late('remove the server', 'Press Remove again'),
  'extensions.enable': late('change the switch', 'Press it again'),
  'extensions.restart': late('restart the servers', 'Press Restart servers again'),
  'schedules.add': late('add the question', 'Press Add again'),
  'schedules.run': late('start the question', 'Press Run now again'),
  'schedules.remove': late('remove the question', 'Press Remove again'),
  'money.edit': late('change the transactions', 'Change them again'),
  'money.unpair': late('split the transfer', 'Do it again'),
  'money.pair': late('pair the two again', 'Do it again'),
  'money.account.save': late('save the account', 'Press Save again'),
  'money.account.remove': late('remove the account', 'Press Remove again'),
  'money.balance': late('save the balance', 'Press Save again'),
  'money.budget': late('save the budget', 'Press Save again'),
  'money.holding.save': late('save the holding', 'Press Save again'),
  'money.holding.remove': late('remove the holding', 'Press Remove again'),
  'money.rule.remove': late('remove the rule', 'Press Remove again'),
  'money.import': late('import the statement', 'Press Import again'),
  'money.undo': late('undo the import', 'Press Undo again'),
  'money.suggest': late('suggest categories', 'Do it again'),
  'money.layout': late('save the layout', 'Change it again'),
  'viewer.camera': late('turn the 3D part', 'Turn it again'),
  'viewer.clip': late('cut the 3D part', 'Do it again'),
  'viewer.select': late('select that on the 3D part', 'Select it again'),
  'viewer.flag': late('change the flag', 'Do it again'),
  'mockup.open': late('open the mockup', 'Open it again'),
  'mockup.pick': late('take your pick', 'Press Use this again'),
  'mockup.point': late('take the element you pointed at', 'Point at it again'),
  'mockup.keep': late('save the mockup', 'Press Save again'),
  'assistant.sendNow': late('send it now', 'Press Send now again'),
  'assistant.again': late('ask again', 'Do it again'),
  'assistant.pause': late('pause the assistant', 'Press Pause again'),
  'assistant.resume': late('start the assistant again', 'Press Resume again'),
  'assistant.allow': late('allow it', 'Allow it again'),
  'assistant.renew': late('keep it', 'Press Keep again'),
  'assistant.goOn': late('note that it should go on', 'Press Go on again'),
  'assistant.nudge.draft': late('draft an answer', 'Press Draft again'),
  'assistant.permission': late('ask macOS', 'Press Allow again'),
  'assistant.setUp': late('set this up', 'Answer again'),
  'assistant.mailSetup': late('set up mail', 'Press Connect again'),
  'assistant.phone': late('set up your phone', 'Press it again'),
  'pictures.draw': late('draw the picture', 'Press Draw again'),
  'pictures.again': late('draw the picture again', 'Press Draw again'),
  'pictures.remove': late('delete the picture', 'Press Delete again'),
};
/** The changes that go however late it is: they do no harm then, or say themselves what they are for. */
const ANY_TIME: Method[] = [
  'session.open',
  'turn.submit',
  'decision.answer',
  'prompt.answer',
  'copy.done',
  'memory.edit',
  'memory.profile',
  'projects.clone',
  'viewer.snapshot',
  'mockup.picture',
  ...(['assistant.answer', 'assistant.reply', 'assistant.takeBack', 'assistant.settle'] as const),
  ...(['assistant.wrong', 'assistant.notNow', 'assistant.end'] as const),
  ...(['assistant.nudge.react', 'assistant.want.end', 'assistant.tone.end'] as const),
  'pictures.stop',
];
const changes = [...(Object.keys(PRESSES) as Method[]), ...ANY_TIME];
const HOUR = 3_600_000;

describe('a request made while the connection is away', () => {
  it('has a rule for every method: a new one goes in the table in web/src/late.ts', () => {
    expect(Object.keys(LATE).sort()).toEqual(Object.keys(methodSchemas).sort());
  });

  it.each(Object.entries(PRESSES))('%s goes within a minute, and later says it was not done', async (name, said) => {
    const method = name as Method;
    const soon = away();
    const sent = ask(soon, method);
    soon.back(59_000);
    expect(soon.methods()).toEqual([method]);
    expect(await failedWith(sent)).toBeUndefined();

    const hourLater = away();
    const tooLate = ask(hourLater, method);
    hourLater.back(60_001);
    expect(hourLater.methods()).toEqual([]);
    expect(await failedWith(tooLate)).toMatchObject({ code: 'late', message: said });
  });

  it('goes however late when that does no harm, or when it changes nothing', async () => {
    const others = (Object.keys(methodSchemas) as Method[]).filter((m) => !(m in PRESSES) && m !== 'turn.interrupt');
    const page = away();
    for (const method of others)
      ask(page, method, method === 'memory.edit' ? { was: 'Likes tea.' } : {}).catch(() => {});
    page.back(HOUR);
    expect(page.methods()).toEqual(others);
  });

  it('an edit of a fact goes within a minute only when it does not say which words it replaces', async () => {
    const page = away();
    const asked = ask(page, 'memory.edit', { uid: 'm1', text: 'Likes coffee.' });
    page.back(HOUR);
    expect(page.methods()).toEqual([]);
    expect((await failedWith(asked))?.message).toBe(late('change the fact', 'Change it again'));
  });

  it('a Stop goes however late when it names its turn, and within a minute when it is for a command', async () => {
    const page = away();
    sendStop(page.connection.request.bind(page.connection), { sessionId: 's1', turnId: 't4' }).catch(() => {});
    const forCommand = sendStop(page.connection.request.bind(page.connection), { sessionId: 's1', turnId: null });
    page.back(HOUR);
    expect(page.methods()).toEqual(['turn.interrupt']);
    expect((await failedWith(forCommand))?.message).toBe(late('stop the command', 'Press Stop again'));
  });

  it('is not asked again by itself once it was too late', async () => {
    const page = away();
    const asked = untilAnswered(() => ask(page, 'sessions.rename'));
    page.back(HOUR);
    expect(await failedWith(asked)).toMatchObject({ code: 'late' });
    expect(page.methods()).toEqual([]);
  });

  it('says of a todo that was not ticked only what happened', async () => {
    const page = away();
    const ticks = ticksOf(tickTodo(page.connection));
    const ticked = ticks.toggle(7, false, {} as ListCard);
    page.back(HOUR);
    await ticked;
    expect(ticks.read().get(7)).toMatchObject({ problem: late('change the todo', 'Press its box again') });
    expect(page.methods()).toEqual([]);
  });

  it('says that a flag, a pick or a pointed element was lost, and nothing of a view that only stayed as it was', async () => {
    const page = away();
    const said: string[] = [];
    const viewer = sessionViewerSource(page.connection, 's1', undefined, (m) => said.push(m));
    const mockups = sessionMockupSource(page.connection, 's1', undefined, (m) => said.push(m));
    const flag = viewer.sendFlag({ target: 'f1', text: 'Too thin' });
    mockups.pick('home', 'B');
    mockups.point('home', 'B', { tag: 'h1', text: 'Hello', path: 'body > h1' });
    void viewer.sendClip(null);
    viewer.sendSelection(['f1']);
    mockups.open('home', 'B');
    page.back(HOUR);
    await new Promise((r) => setTimeout(r, 0));
    expect(page.methods()).toEqual([]);
    expect(said).toEqual([
      late('change the flag', 'Do it again'),
      late('take your pick', 'Press Use this again'),
      late('take the element you pointed at', 'Point at it again'),
    ]);
    // The editor opens again with the words (Viewer.tsx).
    expect(await flag).toBe(false);
  });

  it('says that a flag, a pick or a pointed element was lost with the connection, and nothing of one refused', async () => {
    const lostBy = async (what: 'refuseAll' | 'drop') => {
      const page = away();
      const said: string[] = [];
      page.back(1000);
      const viewer = sessionViewerSource(page.connection, 's1', undefined, (m) => said.push(m));
      const mockups = sessionMockupSource(page.connection, 's1', undefined, (m) => said.push(m));
      const flag = viewer.sendFlag({ target: 'f1', text: 'Too thin' });
      mockups.pick('home', 'B');
      mockups.point('home', 'B', { tag: 'h1', text: 'Hello', path: 'body > h1' });
      page[what]();
      const answered = await flag;
      await new Promise((r) => setTimeout(r, 0));
      return { answered, said };
    };
    // What the engine refuses is gone from the page by then: the version, or the piece.
    expect(await lostBy('refuseAll')).toEqual({ answered: true, said: [] });
    const dropped = 'The connection dropped.';
    expect(await lostBy('drop')).toEqual({ answered: false, said: [dropped, dropped, dropped] });
  });

  it.each([
    ['session.setAuto', { auto: false }, 'change auto mode'],
    ['command.invoke', { line: '/plan on' }, 'run the command'],
    ['session.revise', { action: 'delete', turn: 2 }, 'change the conversation'],
  ] as const)('a message sent after a %s that came too late does not go without it', async (method, params, what) => {
    const page = away();
    ask(page, method, { sessionId: 's1', ...params }).catch(() => {});
    const message = ask(page, 'turn.submit', { sessionId: 's1', text: 'delete the old logs' });
    const elsewhere = ask(page, 'turn.submit', { sessionId: 's2', text: 'hello' });
    page.back(HOUR);
    expect(page.methods()).toEqual(['turn.submit']);
    expect(await failedWith(message)).toMatchObject({
      code: 'late',
      message: `The connection was away for more than a minute, so Quail did not ${what}. Your message was not sent either, because it came after that. Do both again if you still want to.`,
    });
    expect(await failedWith(elsewhere)).toBeUndefined();
  });

  it('a command sent within the minute does not go without the change before it that came too late', async () => {
    const page = away();
    ask(page, 'session.setAuto', { sessionId: 's1', auto: false }).catch(() => {});
    slept += 40_000;
    const command = ask(page, 'command.invoke', { sessionId: 's1', line: '/review' });
    const stop = ask(page, 'turn.interrupt', { sessionId: 's1', turnId: 't4' });
    page.back(30_000);
    expect(page.methods()).toEqual(['turn.interrupt']);
    expect(await failedWith(command)).toMatchObject({ code: 'late' });
    expect(await failedWith(stop)).toBeUndefined();
  });

  it('a message sent before the change that came too late still goes', async () => {
    const page = away();
    ask(page, 'turn.submit', { sessionId: 's1', text: 'hello' }).catch(() => {});
    ask(page, 'session.setAuto', { sessionId: 's1', auto: true }).catch(() => {});
    page.back(HOUR);
    expect(page.methods()).toEqual(['turn.submit']);
  });

  it.each([
    ['sessions.rename', { title: 'Garden shed' }],
    ['sessions.pin', { pinned: true }],
    ['viewer.camera', { camera: {} }],
    ['viewer.clip', { clip: null }],
    ['mockup.open', { name: 'home' }],
    ['mockup.keep', { name: 'home', letter: 'B' }],
  ] as const)(
    'a message goes though a %s before it came too late, as that is nothing to its work',
    async (method, params) => {
      const page = away();
      ask(page, method, { sessionId: 's1', ...params }).catch(() => {});
      ask(page, 'turn.submit', { sessionId: 's1', text: 'make the handle longer' }).catch(() => {});
      page.back(HOUR);
      expect(page.methods()).toEqual(['turn.submit']);
    },
  );

  it('a message goes though a project was pinned before it, which names no conversation', async () => {
    const page = away();
    const pin = ask(page, 'projects.pin', { name: 'site', pinned: true });
    ask(page, 'turn.submit', { sessionId: 's1', text: 'make the handle longer' }).catch(() => {});
    page.back(HOUR);
    expect(await failedWith(pin)).toMatchObject({ code: 'late' });
    expect(page.methods()).toEqual(['turn.submit']);
  });

  it('a message pressed just as the connection is back stays behind the change that waits for its conversation', async () => {
    const page = away();
    page.connection.follow('s1', { lastSeq: () => 0, attached: () => {} });
    const off = ask(page, 'session.setAuto', { sessionId: 's1', auto: false });
    page.back(HOUR);
    const message = ask(page, 'turn.submit', { sessionId: 's1', text: 'delete the old logs' });
    ask(page, 'turn.submit', { sessionId: 's2', text: 'hello' }).catch(() => {});
    expect(page.methods()).toEqual(['session.attach', 'turn.submit']);
    page.answer({ replay: 0 });
    expect(await failedWith(off)).toMatchObject({ code: 'late' });
    expect(await failedWith(message)).toMatchObject({ code: 'late' });
    expect(page.methods()).toEqual(['session.attach', 'turn.submit']);
    ask(page, 'turn.submit', { sessionId: 's1', text: 'and now' }).catch(() => {});
    expect(page.methods()).toEqual(['session.attach', 'turn.submit', 'turn.submit']);
  });

  it('is too late as well when the clock was set back meanwhile', async () => {
    const page = away();
    const asked = ask(page, 'sessions.rename');
    page.back(-HOUR);
    expect(page.methods()).toEqual([]);
    expect(await failedWith(asked)).toMatchObject({ code: 'late' });
  });
});

describe('after a sign-out', () => {
  it.each([...changes, 'turn.interrupt' as const])(
    '%s asked for then is refused, and does not go out with the next sign-in',
    async (method) => {
      const page = away();
      page.connection.signedOut();
      const asked = ask(page, method);
      expect(await failedWith(asked)).toMatchObject({
        code: 'signedOut',
        message: 'You are signed out, so Quail did not do that.',
      });
      page.signIn();
      expect(page.methods()).toEqual([]);
    },
  );

  it('a Stop and a picture that were being sent again and again end with the session', async () => {
    const page = away();
    const stop = sendStop(page.connection.request.bind(page.connection), { sessionId: 's1', turnId: 't4' });
    sendPicture(() => ask(page, 'viewer.snapshot'));
    page.connection.signedOut();
    expect(await failedWith(stop)).toBeDefined();
    page.signIn();
    await new Promise((r) => setTimeout(r, 0));
    expect(page.methods()).toEqual([]);
  });

  it('what only reads is asked again with the next sign-in, so a page that waits for it goes on', async () => {
    const page = away();
    untilAnswered(() => ask(page, 'session.diff')).catch(() => {});
    page.connection.signedOut();
    await new Promise((r) => setTimeout(r, 0));
    page.signIn();
    expect(page.methods()).toEqual(['session.diff']);
  });
});
