import { describe, expect, it } from 'vitest';
import { ASK_KEPT_MS, type ComposerAsk, ComposerAsks, composerAskStep } from '../web/src/composerask';

describe('composerAskStep', () => {
  it('stops a waiting message without a word to the keyboard, whatever voice and home do', () => {
    for (const o of [
      { voice: true, held: false },
      { voice: false, held: true },
    ])
      expect(composerAskStep('stopSending', o)).toBe('stopSending');
  });

  it('focuses the box for a focus ask', () => {
    expect(composerAskStep('focus', { voice: true, held: false })).toBe('focus');
    expect(composerAskStep('focus', { voice: false, held: true })).toBe('focus');
  });

  it('starts or stops dictation where the mic button would, and only focuses while home holds the box', () => {
    expect(composerAskStep('dictate', { voice: true, held: false })).toBe('dictate');
    expect(composerAskStep('dictate', { voice: true, held: true })).toBe('focus');
  });

  it('runs a command from the action search with no word to the keyboard, whatever voice and home do', () => {
    for (const o of [
      { voice: true, held: false },
      { voice: false, held: true },
    ])
      expect(composerAskStep({ run: '/compact' }, o)).toEqual({ run: '/compact' });
  });

  it('hands over a quote as it is, for the box to say whether it takes one', () => {
    for (const o of [
      { voice: true, held: false },
      { voice: false, held: true },
    ])
      expect(composerAskStep({ quote: 'this' }, o)).toEqual({ quote: 'this' });
  });

  it('waits for voice when the engine has not offered it yet, as in a window whose engine is still starting', () => {
    expect(composerAskStep('dictate', { voice: false, held: false })).toBe('wait');
  });
});

/** A listener that records each ask and finishes it. */
const taking = (seen: ComposerAsk[]) => (ask: ComposerAsk) => {
  seen.push(ask);
  return true;
};

describe('ComposerAsks', () => {
  const clock = () => {
    let now = 1000;
    return { now: () => now, pass: (ms: number) => (now += ms) };
  };

  it('hands an ask to the composer that listens', () => {
    const asks = new ComposerAsks(clock().now);
    const seen: ComposerAsk[] = [];
    asks.listen(taking(seen));
    asks.ask('focus');
    asks.ask('dictate');
    expect(seen).toEqual(['focus', 'dictate']);
  });

  it('keeps an ask for the composer that mounts next, as on a page with no message box going home', () => {
    const asks = new ComposerAsks(clock().now);
    asks.ask('dictate');
    const seen: ComposerAsk[] = [];
    asks.listen(taking(seen));
    expect(seen).toEqual(['dictate']);
    // Taken once: the next composer to mount gets nothing.
    const later: ComposerAsk[] = [];
    asks.listen(taking(later));
    expect(later).toEqual([]);
  });

  it('never keeps a Stop, which would stop a message sent later in another box', () => {
    const asks = new ComposerAsks(clock().now);
    asks.ask('focus');
    asks.ask('stopSending');
    const seen: ComposerAsk[] = [];
    asks.listen(taking(seen));
    expect(seen).toEqual(['focus']);
  });

  it('never keeps a quote, which was for the conversation it was made in', () => {
    const asks = new ComposerAsks(clock().now);
    expect(asks.ask({ quote: 'this' })).toBe(false);
    const seen: ComposerAsk[] = [];
    asks.listen(taking(seen));
    expect(seen).toEqual([]);
  });

  it('never keeps a command, which would run later in another conversation, and says that no box took it', () => {
    const asks = new ComposerAsks(clock().now);
    expect(asks.ask({ run: '/clear' })).toBe(false);
    const seen: ComposerAsk[] = [];
    const off = asks.listen(taking(seen));
    expect(seen).toEqual([]);
    expect(asks.ask({ run: '/compact' })).toBe(true);
    expect(seen).toEqual([{ run: '/compact' }]);
    off();
    asks.listen(() => false);
    expect(asks.ask({ run: '/clear' })).toBe(false);
    asks.listen(taking(seen));
    expect(seen).toEqual([{ run: '/compact' }]);
  });

  it("drops a kept ask once it is stale, so a later page doesn't start dictating out of nowhere", () => {
    const time = clock();
    const asks = new ComposerAsks(time.now);
    asks.ask('dictate');
    time.pass(ASK_KEPT_MS + 1);
    const seen: ComposerAsk[] = [];
    asks.listen(taking(seen));
    expect(seen).toEqual([]);
  });

  it('keeps an ask the composer could not finish yet, for when it listens again', () => {
    const asks = new ComposerAsks(clock().now);
    const seen: string[] = [];
    const off = asks.listen((a) => {
      seen.push(`early ${a}`);
      return false;
    });
    asks.ask('dictate');
    off();
    asks.listen((a) => {
      seen.push(`ready ${a}`);
      return true;
    });
    expect(seen).toEqual(['early dictate', 'ready dictate']);
  });

  it('stops handing asks to a composer that stopped listening, and keeps them instead', () => {
    const asks = new ComposerAsks(clock().now);
    const seen: ComposerAsk[] = [];
    const off = asks.listen(taking(seen));
    off();
    asks.ask('focus');
    expect(seen).toEqual([]);
    const next: ComposerAsk[] = [];
    asks.listen(taking(next));
    expect(next).toEqual(['focus']);
  });

  it("leaves the newer composer listening when an older one's cleanup runs after it", () => {
    const asks = new ComposerAsks(clock().now);
    const older = asks.listen(() => true);
    const seen: ComposerAsk[] = [];
    asks.listen(taking(seen));
    older();
    asks.ask('focus');
    expect(seen).toEqual(['focus']);
  });
});
