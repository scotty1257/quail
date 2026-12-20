import { describe, expect, it } from 'vitest';
import { createPageHistory, type HistoryLike, type StorageLike } from '../web/src/pagehistory';

/**
 * A tab's history as a browser keeps it: a list of entries, each with its state, and a position in it. Pushing drops
 * what was ahead; back and forward move the position and fire popstate, here a callback the test calls.
 */
class FakeHistory implements HistoryLike {
  entries: { state: unknown; url: string }[] = [{ state: null, url: '/' }];
  at = 0;
  get state(): unknown {
    return this.entries[this.at].state;
  }
  pushState(state: unknown, _unused: string, url: string): void {
    this.entries = [...this.entries.slice(0, this.at + 1), { state, url }];
    this.at += 1;
  }
  /** Without a url the address stays, as a browser keeps it. */
  replaceState(state: unknown, _unused: string, url?: string): void {
    this.entries[this.at] = { state, url: url ?? this.entries[this.at].url };
  }
  back(): void {
    if (this.at > 0) this.at -= 1;
  }
  forward(): void {
    if (this.at < this.entries.length - 1) this.at += 1;
  }
  get url(): string {
    return this.entries[this.at].url;
  }
}

class FakeStorage implements StorageLike {
  items = new Map<string, string>();
  getItem(key: string): string | null {
    return this.items.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.items.set(key, value);
  }
}

/** Goes back as the buttons do, then tells the tracker as the popstate listener does. */
function back(tracker: ReturnType<typeof createPageHistory>): void {
  tracker.back();
  tracker.popped();
}

function forward(tracker: ReturnType<typeof createPageHistory>): void {
  tracker.forward();
  tracker.popped();
}

describe('the page history the back and forward buttons step through', () => {
  it('has nowhere to go on the first page of a tab', () => {
    const tracker = createPageHistory(new FakeHistory(), new FakeStorage());
    expect(tracker.get()).toEqual({ canGoBack: false, canGoForward: false });
  });

  it('goes back through the pages opened, then forward again', () => {
    const history = new FakeHistory();
    const tracker = createPageHistory(history, new FakeStorage());
    tracker.push('/c/one');
    tracker.push('/settings');
    tracker.push('/c/two');
    expect(tracker.get()).toEqual({ canGoBack: true, canGoForward: false });

    back(tracker);
    expect(history.url).toBe('/settings');
    expect(tracker.get()).toEqual({ canGoBack: true, canGoForward: true });

    back(tracker);
    back(tracker);
    expect(history.url).toBe('/');
    expect(tracker.get()).toEqual({ canGoBack: false, canGoForward: true });

    forward(tracker);
    forward(tracker);
    forward(tracker);
    expect(history.url).toBe('/c/two');
    expect(tracker.get()).toEqual({ canGoBack: true, canGoForward: false });
  });

  it('drops the pages ahead when a new one opens after going back', () => {
    const history = new FakeHistory();
    const tracker = createPageHistory(history, new FakeStorage());
    tracker.push('/c/one');
    tracker.push('/c/two');
    back(tracker);
    tracker.push('/c/three');
    expect(tracker.get()).toEqual({ canGoBack: true, canGoForward: false });
  });

  it('keeps its place when a search rewrites the address in place', () => {
    const history = new FakeHistory();
    const tracker = createPageHistory(history, new FakeStorage());
    tracker.push('/c/one');
    tracker.push('/sessions');
    back(tracker);
    forward(tracker);
    tracker.replace('/sessions?q=bird');
    expect(history.url).toBe('/sessions?q=bird');
    back(tracker);
    expect(history.url).toBe('/c/one');
    expect(tracker.get()).toEqual({ canGoBack: true, canGoForward: true });
  });

  it('remembers both ways after a reload of the tab', () => {
    const history = new FakeHistory();
    const storage = new FakeStorage();
    const first = createPageHistory(history, storage);
    first.push('/c/one');
    first.push('/c/two');
    back(first);
    const reloaded = createPageHistory(history, storage);
    expect(reloaded.get()).toEqual({ canGoBack: true, canGoForward: true });
  });

  it('never steps back off quail to the page before it', () => {
    const history = new FakeHistory();
    history.entries = [
      { state: null, url: 'https://elsewhere.example/' },
      { state: null, url: '/' },
    ];
    history.at = 1;
    const tracker = createPageHistory(history, new FakeStorage());
    tracker.back();
    expect(history.url).toBe('/');
  });

  it('tells its watchers when the buttons change', () => {
    const tracker = createPageHistory(new FakeHistory(), new FakeStorage());
    let told = 0;
    const stop = tracker.subscribe(() => {
      told += 1;
    });
    tracker.push('/c/one');
    stop();
    tracker.push('/c/two');
    expect(told).toBe(1);
  });

  it('still works when the tab will not keep anything in storage', () => {
    const refusing: StorageLike = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('denied');
      },
    };
    const tracker = createPageHistory(new FakeHistory(), refusing);
    tracker.push('/c/one');
    expect(tracker.get()).toEqual({ canGoBack: true, canGoForward: false });
  });
});
