import { describe, expect, it, vi } from 'vitest';
import { drainNext, FollowupQueue } from '../src/ui/followups';

describe('follow-up queue', () => {
  it('runs a follow-up with the images, command line, model and think setting it was typed with', () => {
    const q = new FollowupQueue();
    q.push({ text: 'what is this?', display: 'what is this?  📎 a.png', images: ['/tmp/a.png'] });
    q.push({ text: 'review body', display: '/review', typedLine: '/review', model: 'big:9b', think: true });
    const turn = vi.fn();
    const shell = vi.fn();
    expect(drainNext(q, { turn, shell })).toBe(true);
    expect(turn).toHaveBeenLastCalledWith('what is this?', {
      display: 'what is this?  📎 a.png',
      images: ['/tmp/a.png'],
      model: undefined,
      think: undefined,
    });
    expect(drainNext(q, { turn, shell })).toBe(true);
    expect(turn).toHaveBeenLastCalledWith('review body', {
      display: '/review',
      images: undefined,
      typedLine: '/review',
      model: 'big:9b',
      think: true,
    });
    expect(drainNext(q, { turn, shell })).toBe(false);
    expect(shell).not.toHaveBeenCalled();
  });
  it('gives a message that Stop kept from being sent back as it was typed, once', () => {
    const q = new FollowupQueue();
    q.push({ text: 'Review the code in src.', typed: '/review src', display: '/review src' });
    q.push({ text: 'second' });
    const turn = vi.fn((_text: string, o: { typed?: string }) => q.started(o.typed ?? ''));
    drainNext(q, { turn, shell: vi.fn() });
    expect(q.waiting()).toEqual(['second']);
    expect(q.waiting(true)).toEqual(['/review src', 'second']);
    expect(q.ended(true)).toBe('/review src');
    expect(q.waiting(true)).toEqual(['second']);
    q.started('third');
    expect(q.ended(false)).toBeUndefined();
  });
  it('runs a queued !cmd in the shell instead of sending it to the model', () => {
    const q = new FollowupQueue();
    q.push({ text: 'npm test', typed: '!npm test', shell: true });
    expect(q.labels()).toEqual(['! npm test']);
    const turn = vi.fn();
    const shell = vi.fn();
    drainNext(q, { turn, shell });
    expect(shell).toHaveBeenCalledWith('npm test');
    expect(turn).not.toHaveBeenCalled();
  });
  describe('a message that is still being readied', () => {
    const run = () => ({ turn: vi.fn(), shell: vi.fn() });
    const readying = (waitsFor: 'images' | 'command' = 'images') => ({ waitsFor, stop: new AbortController() });

    it('keeps its place: nothing behind it starts first, and it starts as it was readied', () => {
      const q = new FollowupQueue();
      const place = { text: 'see @a.png', readying: readying() };
      q.push(place);
      q.push({ text: 'second' });
      const to = run();
      expect(drainNext(q, to)).toBe(false);
      expect(q.readying?.waitsFor).toBe('images');
      expect(q.labels()).toEqual(['see @a.png', 'second']);
      expect(q.settle(place, { text: 'see @a.png', images: ['AAAA'] })).toBe(true);
      expect(drainNext(q, to)).toBe(true);
      expect(to.turn).toHaveBeenLastCalledWith('see @a.png', expect.objectContaining({ images: ['AAAA'] }));
      expect(q.labels()).toEqual(['second']);
    });

    it('leaves the queue when it is refused', () => {
      const q = new FollowupQueue();
      const place = { text: 'see @a.png', readying: readying() };
      q.push(place);
      q.push({ text: 'second' });
      expect(q.settle(place, undefined)).toBe(true);
      expect(q.labels()).toEqual(['second']);
      expect(q.readying?.waitsFor).toBeUndefined();
    });

    it('can be ready before its turn, and then goes from its place', () => {
      const q = new FollowupQueue();
      const place = { text: '', display: '/diff', readying: readying('command') };
      for (const f of [{ text: 'first' }, place, { text: 'last' }]) q.push(f);
      expect(q.readying?.waitsFor).toBeUndefined();
      q.settle(place, { text: 'the diff', display: '/diff' });
      expect(q.labels()).toEqual(['first', '/diff', 'last']);
      const to = run();
      while (drainNext(q, to));
      expect(to.turn.mock.calls.map(([text]) => text)).toEqual(['first', 'the diff', 'last']);
    });

    it('comes back as it was typed, and is not sent when it is ready after that', () => {
      const q = new FollowupQueue();
      const place = { text: 'the pasted text', typed: '[pasted #1 · 9 lines]', readying: readying() };
      q.push(place);
      expect(q.takeBack()).toBe('[pasted #1 · 9 lines]');
      expect(q.settle(place, { text: 'the pasted text' })).toBe(false);
      expect(q.length).toBe(0);
    });

    it('is the only one that comes back this way', () => {
      const q = new FollowupQueue();
      q.push({ text: 'ready' });
      q.push({ text: 'see @a.png', readying: readying() });
      expect(q.takeBack()).toBeUndefined();
      expect(q.length).toBe(2);
    });

    it('leaves nothing for the box when it was picked from the list of actions, and is not sent', () => {
      const q = new FollowupQueue();
      const wait = readying('command');
      const place = { text: '', display: '/diff', typed: '/diff', picked: true, readying: wait };
      q.push(place);
      expect(q.leavesText).toBe(false);
      expect(q.takeBack()).toBeUndefined();
      expect(wait.stop.signal.aborted).toBe(true);
      expect(q.settle(place, { text: 'the diff' })).toBe(false);
      // Its turn, stopped before it was sent, leaves nothing either, but quail says so when it leaves.
      q.push({ text: 'the diff', typed: '/diff', picked: true });
      const turn = vi.fn((_text: string, o: { typed?: string; picked?: boolean }) =>
        q.started(o.typed ?? '', o.picked),
      );
      drainNext(q, { turn, shell: vi.fn() });
      expect(q.waiting(true)).toEqual(['/diff']);
      expect(q.ended(true)).toBeUndefined();
    });

    it('stops waiting when it is taken back, or when quail leaves, which still lists it as not sent', () => {
      const q = new FollowupQueue();
      const [first, second] = [readying('command'), readying('command')];
      q.push({ text: '', display: '/diff', typed: '/diff ', readying: first });
      q.push({ text: 'between' });
      q.push({ text: '', display: '/log', typed: '/log ', readying: second });
      expect(q.recall()).toBe('/log ');
      expect(second.stop.signal.aborted).toBe(true);
      expect(first.stop.signal.aborted).toBe(false);
      q.stop();
      expect(first.stop.signal.aborted).toBe(true);
      expect(q.waiting()).toEqual(['/diff ', 'between']);
    });
  });

  it('gives the newest follow-up back to edit', () => {
    const q = new FollowupQueue();
    q.push({ text: 'one' });
    q.push({ text: 'expanded two', typed: 'two [pasted #1 · 9 lines]' });
    expect(q.recall()).toBe('two [pasted #1 · 9 lines]');
    expect(q.labels()).toEqual(['one']);
    expect(q.length).toBe(1);
  });

  describe('a message sent into the running turn', () => {
    const run = () => ({ turn: vi.fn(), shell: vi.fn() });
    const readying = () => ({ waitsFor: 'command' as const, stop: new AbortController() });
    /** A queue whose turn runs, with these behind it. */
    const working = (...texts: string[]) => {
      const q = new FollowupQueue();
      q.started('the first');
      for (const text of texts) q.push({ text });
      return q;
    };

    it('is the oldest, taken once at a step, and starts the next turn as one that steers', () => {
      const q = working('second', 'third');
      expect(q.goesIn).toBe('can');
      expect(q.steering.waits()).toBe(false);
      expect(q.steering.take()).toBe(false);
      expect(q.sendIn()).toBeUndefined();
      expect(q.goesIn).toBe('asked');
      expect(q.steering.waits()).toBe(true);
      expect(q.steering.take()).toBe(true);
      expect(q.steering.take()).toBe(false);
      expect(q.ended(false)).toBeUndefined();
      const to = run();
      drainNext(q, to);
      expect(to.turn).toHaveBeenLastCalledWith('second', expect.objectContaining({ steers: true }));
      // The one behind it waits for that turn, as ever.
      q.started('second');
      expect(q.goesIn).toBe('can');
      expect(q.steering.waits()).toBe(false);
      drainNext(q, to);
      expect(to.turn.mock.lastCall?.[1].steers).toBeUndefined();
    });

    it('goes on with the model of the turn’s command, unless it is one that names its own', () => {
      const pins = { model: 'other', think: false };
      for (const [own, model] of [
        [{}, 'other'],
        [{ model: 'mine' }, 'mine'],
      ] as const) {
        const q = working();
        q.push({ text: 'second', ...own });
        q.push({ text: 'third' });
        q.sendIn();
        q.steering.take(pins);
        const to = run();
        drainNext(q, to);
        drainNext(q, to);
        expect(to.turn.mock.calls.map(([, opts]) => opts.model)).toEqual([model, undefined]);
      }
    });

    it('is an ordinary one again when the turn ends by itself, or is stopped, before the step', () => {
      const q = working('second');
      q.sendIn();
      q.ended(false);
      expect(q.goesIn).toBeUndefined();
      const to = run();
      drainNext(q, to);
      expect(to.turn.mock.lastCall?.[1].steers).toBeUndefined();
    });

    it('can be taken back once marked, and not once the turn has ended for it', () => {
      const q = working('second');
      q.sendIn();
      expect(q.recall()).toBe('second');
      expect(q.steering.waits()).toBe(false);
      q.push({ text: 'third' });
      q.sendIn();
      q.steering.take();
      expect(q.recall()).toBeUndefined();
      expect(q.waiting()).toEqual(['third']);
    });

    it('is none without a turn: while /compact runs, for one', () => {
      const q = new FollowupQueue();
      q.push({ text: 'second' });
      expect(q.goesIn).toBeUndefined();
      expect(q.sendIn()).toBeUndefined();
      expect(q.steering.waits()).toBe(false);
    });

    it('is no !cmd, which says why', () => {
      const q = new FollowupQueue();
      q.started('the first');
      q.push({ text: 'npm test', shell: true });
      q.push({ text: 'second' });
      expect(q.goesIn).toBeUndefined();
      expect(q.sendIn()).toBe(
        "A shell command sends nothing to the model, so it can't go in now: it runs when quail is done.",
      );
      expect(q.steering.waits()).toBe(false);
    });

    it('goes in as it was readied, once it is', () => {
      const q = working();
      const place = { text: '', display: '/review', readying: readying() };
      q.push(place);
      q.sendIn();
      expect(q.goesIn).toBe('asked');
      expect(q.steering.waits()).toBe(false);
      expect(q.steering.take()).toBe(false);
      q.settle(place, { text: 'Review it.', display: '/review' });
      expect(q.steering.waits()).toBe(true);
      expect(q.steering.take()).toBe(true);
    });
  });
});
