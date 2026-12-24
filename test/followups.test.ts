import { describe, expect, it, vi } from 'vitest';
import { drainNext, FollowupQueue } from '../src/ui/followups';

describe('follow-up queue', () => {
  it('runs a follow-up with the images, command line, model and think setting it was typed with', () => {
    const q = new FollowupQueue();
    q.push({ text: 'what is this?', display: 'what is this?  📎 a.png', images: ['/tmp/a.png'] });
    q.push({ text: 'review body', display: '/review', line: '/review', model: 'big:9b', think: true });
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
      line: '/review',
      model: 'big:9b',
      think: true,
    });
    expect(drainNext(q, { turn, shell })).toBe(false);
    expect(shell).not.toHaveBeenCalled();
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
  it('gives the newest follow-up back to edit', () => {
    const q = new FollowupQueue();
    q.push({ text: 'one' });
    q.push({ text: 'expanded two', typed: 'two [pasted #1 · 9 lines]' });
    expect(q.recall()).toBe('two [pasted #1 · 9 lines]');
    expect(q.labels()).toEqual(['one']);
    expect(q.length).toBe(1);
  });
});
