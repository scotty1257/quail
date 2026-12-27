import { describe, expect, it } from 'vitest';
import { MAX_REPLY_CHARS, MAX_REQUESTS, RequestMemory, whenLost } from '../src/engine/outcomes';
import type { RequestOutcome } from '../src/engine/protocol/results';

/*
 * What the hub remembers of the requests that must not be made twice, and what it lets go of. How a client asks is in
 * test/desktop-hub.test.ts; how the page uses the answer is in test/web-reattach.test.ts.
 */

const ok = (result: Record<string, unknown> = {}): RequestOutcome => ({ ok: true, result });

/** Remembers a request the host has answered with `reply`. */
async function done(memory: RequestMemory, id: string, reply = ok(), sessionId = 's') {
  const asked = memory.remember(sessionId, id);
  memory.answered(asked, reply);
  await memory.serve(asked, Promise.resolve());
}

describe('the replies the hub remembers', () => {
  it('lets the oldest go past its count, and never one that is still running', async () => {
    const memory = new RequestMemory();
    let finish = () => {};
    const slow = memory.remember('s', 'slow');
    const serving = memory.serve(slow, new Promise((r) => (finish = r)));
    for (let i = 0; i <= MAX_REQUESTS; i++) await done(memory, `r${i}`);
    expect(await memory.outcome('s', 'r1')).toBeNull();
    expect(await memory.outcome('s', 'r2')).toEqual(ok());
    const told = memory.outcome('s', 'slow');
    memory.answered(slow, ok({ ran: true }));
    finish();
    await serving;
    expect(await told).toEqual(ok({ ran: true }));
  });

  it('keeps a message’s reply through a day of other requests, in every conversation together', async () => {
    const memory = new RequestMemory();
    await done(memory, 'message', ok({ turnId: 't1' }));
    for (let i = 0; i < 2000; i++) await done(memory, `r${i}`, ok({ turnId: 't2' }), `other${i % 7}`);
    expect(await memory.outcome('s', 'message')).toEqual(ok({ turnId: 't1' }));
  });

  it('lets pictures go before any message’s reply, however old that is', async () => {
    const memory = new RequestMemory();
    await done(memory, 'message', ok({ turnId: 't1' }));
    const taken = ok({ text: 'look', images: ['A'.repeat(MAX_REPLY_CHARS / 4)] });
    for (let i = 0; i < 6; i++) await done(memory, `p${i}`, taken);
    expect(await memory.outcome('s', 'message')).toEqual(ok({ turnId: 't1' }));
    expect(await memory.outcome('s', 'p2')).toBeNull();
    expect(await memory.outcome('s', 'p5')).toEqual(taken);
  });

  it('holds no more than its cap of pictures, letting the oldest go first', async () => {
    const memory = new RequestMemory();
    const taken = ok({ text: 'look', images: ['A'.repeat(MAX_REPLY_CHARS / 8)] });
    for (let i = 0; i < 10; i++) await done(memory, `r${i}`, taken);
    const kept = await Promise.all(Array.from({ length: 10 }, (_, i) => memory.outcome('s', `r${i}`)));
    expect(kept.map((r) => r !== null)).toEqual([false, false, false, true, true, true, true, true, true, true]);
  });

  it('says to run a command again whose work was for the page that lost the reply', async () => {
    const memory = new RequestMemory();
    const copy = memory.remember('s', 'copy');
    copy.toldIfLost = whenLost({ effect: 'copy' });
    memory.answered(copy, ok({ ran: true }));
    await memory.serve(copy, Promise.resolve());
    const told = await memory.outcome('s', 'copy');
    expect(told?.ok === false && told.error.message).toContain('Run the command again.');
    // Not given back: it ran, and asking twice says the same.
    expect(await memory.outcome('s', 'copy')).toEqual(told);
    expect(memory.gaveBack('s', 'copy')).toBe(false);
  });

  it('says where the copy of /fork is, which running it again would make once more', async () => {
    const memory = new RequestMemory();
    const fork = memory.remember('s', 'fork');
    fork.toldIfLost = whenLost({ effect: 'open', surface: 'conversation' });
    memory.answered(fork, ok({ ran: true }));
    await memory.serve(fork, Promise.resolve());
    expect(await memory.outcome('s', 'fork')).toMatchObject({
      ok: false,
      error: {
        code: 'unavailable',
        message: 'The connection dropped before this page could open the copy. It is saved, on the Conversations page.',
      },
    });
    // Another pane opens again at a second try, and nothing is made twice.
    expect(whenLost({ effect: 'open', surface: 'changes' })).toContain('Run the command again.');
  });

  it('forgets a deleted conversation, and no other', async () => {
    const memory = new RequestMemory();
    await done(memory, 'a');
    await done(memory, 'b', ok(), 'other');
    memory.forget(['s']);
    expect(await memory.outcome('s', 'a')).toBeNull();
    expect(await memory.outcome('other', 'b')).toEqual(ok());
  });

  it('asks what waits only for a request it does not remember, which then has not been given back', async () => {
    const memory = new RequestMemory();
    memory.answered(memory.remember('s', 'known'), { ok: true, result: { turnId: 't1' } });
    const waits = () => ({ ok: true as const, result: { queued: true } });
    expect(await memory.outcome('s', 'known', waits)).toEqual({ ok: true, result: { turnId: 't1' } });
    expect(await memory.outcome('s', 'earlier', waits)).toEqual({ ok: true, result: { queued: true } });
    expect(memory.gaveBack('s', 'earlier')).toBe(false);
    expect(await memory.outcome('s', 'never', () => undefined)).toBeNull();
    expect(memory.gaveBack('s', 'never')).toBe(true);
  });

  it('remembers which request it said never came, in that conversation alone, and keeps the replies it has', async () => {
    const memory = new RequestMemory();
    for (let i = 0; i < 64; i++) await done(memory, `r${i}`);
    expect(memory.gaveBack('s', 'late')).toBe(false);
    expect(await memory.outcome('s', 'late')).toBeNull();
    expect(memory.gaveBack('s', 'late')).toBe(true);
    // One conversation's client cannot have a request in another refused.
    expect(memory.gaveBack('other', 'late')).toBe(false);
    expect(await memory.outcome('s', 'r0')).toEqual(ok());
    expect(memory.gaveBack('s', 'r0')).toBe(false);
  });
});
