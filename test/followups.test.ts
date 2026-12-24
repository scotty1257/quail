import { describe, expect, it, vi } from 'vitest';
import { drainNext, FollowupQueue } from '../src/ui/followups';

describe('follow-up queue', () => {
  it('runs a follow-up with the images, command line, model and think setting it was typed with', () => {
    const q = new FollowupQueue();
    q.push({ text: 'what is this?', display: 'what is this?  📎 a.png', images: ['/tmp/a.png'] });
    q.push({ text: 'review body', display: '/review', line: '/review', model: 'big:9b', think: true });
    const turn = vi.fn();
    const shell = vi.fn();
    const hold = vi.fn();
    expect(drainNext(q, { turn, shell, hold })).toBe(true);
    expect(turn).toHaveBeenLastCalledWith('what is this?', {
      display: 'what is this?  📎 a.png',
      images: ['/tmp/a.png'],
      model: undefined,
      think: undefined,
    });
    expect(drainNext(q, { turn, shell, hold })).toBe(true);
    expect(turn).toHaveBeenLastCalledWith('review body', {
      display: '/review',
      images: undefined,
      line: '/review',
      model: 'big:9b',
      think: true,
    });
    expect(drainNext(q, { turn, shell, hold })).toBe(false);
    expect(shell).not.toHaveBeenCalled();
  });
  it('runs a queued !cmd in the shell instead of sending it to the model', () => {
    const q = new FollowupQueue();
    q.push({ text: 'npm test', typed: '!npm test', shell: true });
    expect(q.labels()).toEqual(['! npm test']);
    const turn = vi.fn();
    const shell = vi.fn();
    const hold = vi.fn();
    drainNext(q, { turn, shell, hold });
    expect(shell).toHaveBeenCalledWith('npm test');
    expect(turn).not.toHaveBeenCalled();
  });
  describe('a message that is still being readied', () => {
    const run = () => ({ turn: vi.fn(), shell: vi.fn(), hold: vi.fn() });

    it('keeps its place: nothing behind it starts first, and it starts as it was readied', () => {
      const q = new FollowupQueue();
      const place = { text: 'see @a.png', readying: true };
      q.push(place);
      q.push({ text: 'second' });
      const to = run();
      expect(drainNext(q, to)).toBe(false);
      expect(q.isReadying).toBe(true);
      expect(q.labels()).toEqual(['see @a.png', 'second']);
      expect(q.settle(place, { text: 'see @a.png', images: ['AAAA'] })).toBe(true);
      expect(drainNext(q, to)).toBe(true);
      expect(to.turn).toHaveBeenLastCalledWith('see @a.png', expect.objectContaining({ images: ['AAAA'] }));
      expect(q.labels()).toEqual(['second']);
    });

    it('leaves the queue when it is refused', () => {
      const q = new FollowupQueue();
      const place = { text: 'see @a.png', readying: true };
      q.push(place);
      q.push({ text: 'second' });
      expect(q.settle(place, undefined)).toBe(true);
      expect(q.labels()).toEqual(['second']);
      expect(q.isReadying).toBe(false);
    });

    it('comes back as it was typed, and is not sent when it is ready after that', () => {
      const q = new FollowupQueue();
      const place = { text: 'the pasted text', typed: '[pasted #1 · 9 lines]', readying: true };
      q.push(place);
      expect(q.takeBack()).toBe('[pasted #1 · 9 lines]');
      expect(q.settle(place, { text: 'the pasted text' })).toBe(false);
      expect(q.length).toBe(0);
    });

    it('is the only one that comes back this way', () => {
      const q = new FollowupQueue();
      q.push({ text: 'ready' });
      q.push({ text: 'see @a.png', readying: true });
      expect(q.takeBack()).toBeUndefined();
      expect(q.length).toBe(2);
    });
  });

  it('keeps the place of a command still being written, and lets nothing go before it', () => {
    const q = new FollowupQueue();
    const writing = new AbortController();
    q.push({ text: '', display: '/diff', typed: '/diff', writing });
    q.push({ text: 'after' });
    expect(q.labels()).toEqual(['/diff', 'after']);
    const run = { turn: vi.fn(), shell: vi.fn(), hold: vi.fn() };
    drainNext(q, run);
    expect(run.hold).toHaveBeenCalledWith(writing);
    expect(run.turn).not.toHaveBeenCalled();
    // On its turn it no longer waits behind anything, but it was not sent either.
    expect(q.labels()).toEqual(['after']);
    expect(q.waiting()).toEqual(['/diff', 'after']);
    q.written(writing);
    expect(q.waiting()).toEqual(['after']);
    // Written before its turn came, it runs from its place; one that failed gives the place up.
    const next = new AbortController();
    q.push({ text: '', display: '/fails', writing: next });
    q.written(next);
    expect(q.labels()).toEqual(['after']);
  });
  it('fills the place with what was written, and ends the writing when it is taken back', () => {
    const q = new FollowupQueue();
    const [one, two] = [new AbortController(), new AbortController()];
    q.push({ text: '', display: '/diff', writing: one });
    q.push({ text: '', display: '/log', typed: '/log', writing: two });
    q.written(one, { text: 'the diff', display: '/diff' });
    expect(q.recall()).toBe('/log');
    expect(two.signal.aborted).toBe(true);
    const run = { turn: vi.fn(), shell: vi.fn(), hold: vi.fn() };
    drainNext(q, run);
    expect(run.turn).toHaveBeenCalledWith('the diff', expect.objectContaining({ display: '/diff' }));
  });
  it('gives the newest follow-up back to edit', () => {
    const q = new FollowupQueue();
    q.push({ text: 'one' });
    q.push({ text: 'expanded two', typed: 'two [pasted #1 · 9 lines]' });
    expect(q.recall()).toBe('two [pasted #1 · 9 lines]');
    expect(q.labels()).toEqual(['one']);
    expect(q.length).toBe(1);
  });
});
