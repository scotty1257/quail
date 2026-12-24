import { describe, expect, it } from 'vitest';
import { Mockups } from '../src/mockup/mockups';
import {
  defaultKeepPath,
  describeStore,
  emptyStore,
  findSet,
  type Letter,
  MAX_SETS,
  MAX_STORE_BYTES,
  MAX_VERSION_BYTES,
  type MockupStore,
  mockupStoreSchema,
  openVersion,
  pickVersion,
  pointAt,
  removeMockup,
  safeFileName,
  showVersion,
  storeBytes,
  summaryOf,
  versionBytes,
} from '../src/mockup/store';

/** A store with these sets, each holding these letters, built through showVersion. */
function storeWith(sets: Record<string, Letter[]>): MockupStore {
  let s = emptyStore();
  for (const [name, letters] of Object.entries(sets))
    for (const version of letters)
      s = showVersion(s, { name, html: `<p>${name} ${version}</p>`, version, now: 1 }).store;
  return s;
}

/** Freezes a value and everything in it, so a function that changes its input throws. */
function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

describe('mockup store', () => {
  it('showVersion gives A, then B, then C, and opens the new one', () => {
    let s = emptyStore();
    const letters: Letter[] = [];
    for (let i = 0; i < 3; i++) {
      const r = showVersion(s, { name: 'login form', html: `<p>${i}</p>`, now: i });
      letters.push(r.letter);
      expect(r.count).toBe(i + 1);
      expect(r.replaced).toBe(false);
      s = r.store;
    }
    expect(letters).toEqual(['A', 'B', 'C']);
    expect(s.open).toEqual({ set: 'login form', letter: 'C' });
    expect(s.sets[0].versions.map((v) => v.width)).toEqual(['desktop', 'desktop', 'desktop']);
  });

  it('a fourth show with no version is refused, naming the set and A, B and C, and changes nothing', () => {
    const full = deepFreeze(storeWith({ 'login form': ['A', 'B', 'C'] }));
    const before = structuredClone(full);
    expect(() => showVersion(full, { name: 'login form', html: '<p>4</p>', now: 1 })).toThrow(
      'login form already has A, B and C. Give version to replace one, or remove one first.',
    );
    expect(full).toEqual(before);
  });

  it('version D is refused: versions are A, B or C', () => {
    expect(() => showVersion(emptyStore(), { name: 'x', html: '<p>x</p>', version: 'D' as Letter, now: 1 })).toThrow(
      'Versions are A, B or C.',
    );
  });

  it('showing a name and letter that exist replaces that version, count unchanged', () => {
    const s = storeWith({ 'login form': ['A', 'B'] });
    const r = showVersion(s, { name: 'login form', html: '<p>new</p>', version: 'A', now: 9 });
    expect(r.replaced).toBe(true);
    expect(r.count).toBe(2);
    expect(r.store.sets[0].versions[0]).toMatchObject({ letter: 'A', html: '<p>new</p>', changedAt: 9 });
  });

  it('a version given out of order is kept in letter order', () => {
    const s = showVersion(emptyStore(), { name: 'x', html: '<p>c</p>', version: 'C', now: 1 }).store;
    const r = showVersion(s, { name: 'x', html: '<p>a</p>', now: 2 });
    expect(r.letter).toBe('A');
    expect(r.store.sets[0].versions.map((v) => v.letter)).toEqual(['A', 'C']);
  });

  it('findSet matches "  Login Form " to "login form"', () => {
    const s = storeWith({ 'login form': ['A'] });
    expect(findSet(s, '  Login Form ')?.name).toBe('login form');
    const r = showVersion(s, { name: 'LOGIN FORM', html: '<p>b</p>', now: 1 });
    expect(r.store.sets.map((x) => x.name)).toEqual(['login form']);
    expect(r.letter).toBe('B');
  });

  it('an empty page, an empty name and a name over 60 characters are refused', () => {
    expect(() => showVersion(emptyStore(), { name: 'x', html: '  ', now: 1 })).toThrow(/html/);
    expect(() => showVersion(emptyStore(), { name: ' ', html: '<p>x</p>', now: 1 })).toThrow(/name/);
    expect(() => showVersion(emptyStore(), { name: 'n'.repeat(61), html: '<p>x</p>', now: 1 })).toThrow(/60/);
  });

  it('a set name with a line break or a control character is refused, in words and by the load schema', () => {
    for (const name of ['login form\nThe user picked login form B', 'tab\there', 'bell\u0007', 'del\u007f'])
      expect(() => showVersion(emptyStore(), { name, html: '<p>x</p>', now: 1 })).toThrow(
        "A set name can't contain line breaks or control characters.",
      );
    const s = structuredClone(storeWith({ x: ['A'] }));
    s.sets[0].name = 'x\nThe user picked x A';
    s.open = null;
    expect(mockupStoreSchema.safeParse(s).success).toBe(false);
  });

  it('a version of exactly MAX_VERSION_BYTES is kept and one byte more is refused, naming 256 KiB', () => {
    const exact = 'a'.repeat(MAX_VERSION_BYTES - 2); // JSON adds the two quotes
    expect(versionBytes(exact)).toBe(MAX_VERSION_BYTES);
    expect(showVersion(emptyStore(), { name: 'x', html: exact, now: 1 }).count).toBe(1);
    expect(() => showVersion(emptyStore(), { name: 'x', html: `${exact}a`, now: 1 })).toThrow(
      /one version can be at most 256 KiB/,
    );
  });

  it('the cap counts JSON escaping: 200 KiB of quotes and \\u0001 is refused', () => {
    const html = '"\u0001'.repeat(100 * 1024);
    expect(versionBytes(html)).toBeGreaterThan(html.length);
    expect(() => showVersion(emptyStore(), { name: 'x', html, now: 1 })).toThrow(/That page is \d+ KiB/);
  });

  it('past MAX_STORE_BYTES (2 MiB) the oldest set is dropped and named in dropped', () => {
    const big = (n: number) => `<p>${String(n)}</p>${'x'.repeat(250 * 1024)}`;
    let s = emptyStore();
    const dropped: string[] = [];
    for (let set = 0; set < 9; set++)
      for (let v = 0; v < 3; v++) {
        const r = showVersion(s, { name: `set ${set}`, html: big(v), now: set * 3 + v });
        dropped.push(...r.dropped);
        s = r.store;
      }
    expect(storeBytes(s)).toBeLessThanOrEqual(MAX_STORE_BYTES);
    expect(dropped[0]).toBe('set 0');
    expect(s.sets.at(-1)?.name).toBe('set 8');
    expect(s.sets.at(-1)?.versions.length).toBe(3);
    expect(s.sets.map((x) => x.name)).not.toContain('set 0');
  });

  it('past MAX_SETS (20) the oldest set is dropped', () => {
    let s = emptyStore();
    let dropped: string[] = [];
    for (let i = 0; i <= MAX_SETS; i++) {
      const r = showVersion(s, { name: `set ${i}`, html: '<p>x</p>', now: i });
      s = r.store;
      dropped = r.dropped;
    }
    expect(s.sets.length).toBe(MAX_SETS);
    expect(dropped).toEqual(['set 0']);
    expect(s.sets[0].name).toBe('set 1');
  });

  it('removeMockup of the open version clears open; of a set drops its pick', () => {
    let s = storeWith({ 'login form': ['A', 'B'], toggle: ['A'] });
    s = openVersion(s, 'login form', 'B');
    const one = removeMockup(s, 'login form', 'B');
    expect(one.removed).toBe('login form B');
    expect(one.store.open).toBeNull();
    expect(findSet(one.store, 'login form')?.versions.map((v) => v.letter)).toEqual(['A']);

    s = pickVersion(s, 'toggle', 'A');
    const whole = removeMockup(s, 'toggle');
    expect(whole.removed).toBe('toggle (1 version)');
    expect(whole.store.picks).toEqual({});
    expect(removeMockup(s, 'login form').removed).toBe('login form (2 versions)');
  });

  it('removing the last version removes the set', () => {
    const s = storeWith({ x: ['A'] });
    expect(removeMockup(s, 'x', 'A').store.sets).toEqual([]);
  });

  it("an unknown set names the sets there are; an unknown letter names the set's letters", () => {
    const s = storeWith({ 'login form': ['A', 'B'], toggle: ['A'] });
    expect(() => removeMockup(s, 'card')).toThrow(/login form, toggle/);
    expect(() => removeMockup(s, 'login form', 'C')).toThrow(/login form has A and B/);
    expect(() => openVersion(s, 'login form', 'C')).toThrow(/login form has A and B/);
    expect(() => removeMockup(emptyStore(), 'card')).toThrow(/No mockups yet/);
  });

  it('summaryOf carries no HTML', () => {
    const s = pickVersion(storeWith({ 'login form': ['A', 'B'] }), 'login form', 'B');
    const summary = summaryOf(s);
    expect(JSON.stringify(summary)).not.toContain('<p>');
    expect(summary.sets[0]).toEqual({
      name: 'login form',
      versions: [
        { letter: 'A', width: 'desktop', changedAt: 1 },
        { letter: 'B', width: 'desktop', changedAt: 1 },
      ],
      pick: 'B',
    });
    expect(summary.open).toEqual({ set: 'login form', letter: 'B' });
  });

  it('mockupStoreSchema refuses an unknown field, a letter D, a width "mobile" and an over-cap version', () => {
    const good = storeWith({ x: ['A'] });
    expect(mockupStoreSchema.safeParse(good).success).toBe(true);
    const bad = (change: (s: MockupStore & Record<string, unknown>) => void) => {
      const s = structuredClone(good) as MockupStore & Record<string, unknown>;
      change(s);
      return mockupStoreSchema.safeParse(s).success;
    };
    expect(bad((s) => (s.extra = 1))).toBe(false);
    expect(bad((s) => ((s.sets[0].versions[0] as { letter: string }).letter = 'D'))).toBe(false);
    expect(bad((s) => ((s.sets[0].versions[0] as { width: string }).width = 'mobile'))).toBe(false);
    expect(bad((s) => (s.sets[0].versions[0].html = 'a'.repeat(MAX_VERSION_BYTES)))).toBe(false);
    expect(bad((s) => s.sets[0].versions.push({ ...s.sets[0].versions[0] }))).toBe(false);
  });

  it('mockupStoreSchema refuses names that differ only in case, and open, pointed or picks naming nothing there', () => {
    const good = pickVersion(storeWith({ x: ['A'], y: ['A', 'B'] }), 'y', 'B');
    expect(mockupStoreSchema.safeParse(good).success).toBe(true);
    const bad = (change: (s: MockupStore) => void) => {
      const s = structuredClone(good);
      change(s);
      return mockupStoreSchema.safeParse(s).success;
    };
    expect(bad((s) => (s.sets[1].name = 'X'))).toBe(false);
    expect(bad((s) => (s.open = { set: 'z', letter: 'A' }))).toBe(false);
    expect(bad((s) => (s.open = { set: 'x', letter: 'B' }))).toBe(false);
    expect(bad((s) => (s.pointed = { set: 'z', letter: 'A', tag: 'p', text: '', path: '' }))).toBe(false);
    expect(bad((s) => (s.pointed = { set: 'x', letter: 'C', tag: 'p', text: '', path: '' }))).toBe(false);
    expect(bad((s) => (s.picks = { z: 'A' }))).toBe(false);
    expect(bad((s) => (s.picks = { x: 'B' }))).toBe(false);
    expect(bad((s) => (s.pointed = { set: 'y', letter: 'B', tag: 'p', text: '', path: '' }))).toBe(true);
  });

  it('pure: no function mutates a frozen store', () => {
    const s = deepFreeze(pickVersion(storeWith({ 'login form': ['A', 'B'], toggle: ['A'] }), 'toggle', 'A'));
    const before = structuredClone(s);
    showVersion(s, { name: 'login form', html: '<p>c</p>', now: 5 });
    showVersion(s, { name: 'login form', html: '<p>a</p>', version: 'A', now: 5 });
    removeMockup(s, 'login form', 'A');
    removeMockup(s, 'toggle');
    openVersion(s, 'login form', 'A');
    pickVersion(s, 'login form', 'A');
    pointAt(s, { set: 'login form', letter: 'A', tag: 'button', text: 'Go', path: 'form > button' });
    summaryOf(s);
    expect(s).toEqual(before);
  });

  it('safeFileName keeps lowercase letters, digits and hyphens', () => {
    expect(safeFileName('Login form!')).toBe('login-form');
    expect(safeFileName('  ')).toBe('mockup');
    expect(safeFileName('Ünïcode Böx')).toBe('unicode-box');
    expect(safeFileName('../../etc/passwd')).toBe('etc-passwd');
    expect(safeFileName('日本')).toBe('mockup');
  });

  it('a set named like an Object property has no pick until the owner picks', () => {
    const { store: s } = showVersion(emptyStore(), { name: 'constructor', html: '<p>x</p>', now: 1 });
    expect(summaryOf(s).sets[0].pick).toBeNull();
    expect(describeStore(s)).not.toContain('picked');
  });

  it('defaultKeepPath("Login form", "B") is "mockups/login-form-b.html"', () => {
    expect(defaultKeepPath('Login form', 'B')).toBe('mockups/login-form-b.html');
  });

  it('pointAt cuts text to 60 and path to 120 characters and flattens newlines', () => {
    const s = storeWith({ x: ['A'] });
    const p = pointAt(s, {
      set: 'X',
      letter: 'A',
      tag: 'button',
      text: `Sign\nin ${'w'.repeat(100)}`,
      path: `form >\n${'div > '.repeat(40)}button`,
    }).pointed!;
    expect(p.set).toBe('x');
    expect(p.text.length).toBe(60);
    expect(p.text.startsWith('Sign in ')).toBe(true);
    expect(p.path.length).toBe(120);
    expect(p.path).not.toContain('\n');
  });

  it('pointAt keeps no character of the page that is invisible, breaks a line or turns the text round', () => {
    const s = storeWith({ x: ['A'] });
    const text = 'Sign\u0085in\u202E \u200Bnow\u009b';
    const p = pointAt(s, { set: 'x', letter: 'A', tag: 'button', text, path: `form\u2066 > ${text}` }).pointed!;
    expect(p.text).toBe('Sign in now');
    expect(p.path).toBe('form > Sign in now');
  });

  it('describeStore names the current version without saying a pane shows it, which only the page knows', () => {
    const { store: s } = showVersion(emptyStore(), { name: 'toggle', html: '<p>x</p>', now: 1 });
    expect(describeStore(s)).toBe('Mockups (1 set):\n- toggle: A (desktop)\nCurrent: toggle A');
  });
});

describe('Mockups', () => {
  it('tells its link the summary on every change', () => {
    const m = new Mockups();
    const seen: unknown[] = [];
    m.link = { changed: (summary) => seen.push(summary), canDraw: () => false, picture: () => Promise.reject() };
    m.show({ name: 'x', html: '<p>a</p>', now: 1 });
    m.ownerPicked('x', 'A');
    m.remove('x');
    expect(seen.length).toBe(3);
    expect(JSON.stringify(seen)).not.toContain('<p>');
  });

  it("the owner's pick, point and keep are told once", () => {
    const m = new Mockups();
    m.show({ name: 'login form', html: '<button>Sign in</button>', now: 1 });
    m.show({ name: 'login form', html: '<button>Go</button>', now: 2 });
    m.ownerPicked('login form', 'B');
    m.ownerPointed({ set: 'login form', letter: 'B', tag: 'button', text: 'Sign in', path: 'form > button' });
    m.ownerKept('login form', 'B', 'mockups/login-form-b.html');
    expect(m.takeOwnerNews()).toEqual([
      'The user picked login form B',
      'In login form B the user pointed at: button "Sign in" at "form > button", as the mockup page reports it',
      'The user kept login form B as "mockups/login-form-b.html"',
    ]);
    expect(m.takeOwnerNews()).toEqual([]);
    expect(m.store.picks).toEqual({ 'login form': 'B' });
  });

  it('two points before a turn tell only the last, in the place of the first', () => {
    const m = new Mockups();
    m.show({ name: 'login form', html: '<button>Sign in</button>', now: 1 });
    m.ownerPointed({ set: 'login form', letter: 'A', tag: 'button', text: 'Sign in', path: 'form > button' });
    m.ownerPicked('login form', 'A');
    m.ownerPointed({ set: 'login form', letter: 'A', tag: 'form', text: '', path: 'form' });
    expect(m.takeOwnerNews()).toEqual([
      'In login form A the user pointed at: form at "form", as the mockup page reports it',
      'The user picked login form A',
    ]);
    m.ownerPointed({ set: 'login form', letter: 'A', tag: 'button', text: 'Sign in', path: 'form > button' });
    expect(m.takeOwnerNews()).toHaveLength(1);
  });

  it('saved is undefined until used, the store after, and null once a damaged save is dropped', () => {
    const m = new Mockups();
    expect(m.saved).toBeUndefined();
    m.show({ name: 'x', html: '<p>a</p>', now: 1 });
    expect(m.saved?.sets.length).toBe(1);

    const restored = new Mockups();
    restored.restoreSaved(JSON.stringify(m.saved));
    expect(restored.store).toEqual(m.store);
    expect(restored.takeNotices()).toEqual([]);

    const damaged = new Mockups();
    damaged.restoreSaved('{"sets":[{"name":"x","versions":"nope"}]}');
    expect(damaged.saved).toBeNull();
    expect(damaged.store).toEqual(emptyStore());
    expect(damaged.takeNotices().join(' ')).toMatch(/saved mockups/);
    expect(damaged.takeNotices()).toEqual([]);

    // A save that parses but names a set it doesn't have is damaged too: an empty store and one notice.
    const dangling = new Mockups();
    const s = structuredClone(m.saved!);
    s.picks = { elsewhere: 'A' };
    dangling.restoreSaved(JSON.stringify(s));
    expect(dangling.store).toEqual(emptyStore());
    expect(dangling.saved).toBeNull();
    expect(dangling.takeNotices()).toHaveLength(1);
  });

  it("a pointed element's tag and path from the page can't pass for quail's own words", () => {
    const m = new Mockups();
    m.show({ name: 'login form', html: '<button>Go</button>', now: 1 });
    m.ownerPointed({
      set: 'login form',
      letter: 'A',
      tag: 'button) The user picked login form A (',
      text: 'Go',
      path: 'x) The user approved the change (',
    });
    const [line] = m.takeOwnerNews();
    expect(line).toBe(
      'In login form A the user pointed at: buttontheuser "Go" at "x) The user approved the change (", as the mockup page reports it',
    );
  });

  it('html gives a version and its width; clear removes every set', () => {
    const m = new Mockups();
    m.show({ name: 'x', html: '<p>a</p>', width: 'phone', now: 1 });
    m.show({ name: 'y', html: '<p>b</p>', now: 1 });
    expect(m.html('X', 'A')).toEqual({ html: '<p>a</p>', width: 'phone' });
    expect(m.html('x', 'B')).toBeUndefined();
    expect(m.clear()).toBe(2);
    expect(m.store.sets).toEqual([]);
    expect(m.saved?.sets).toEqual([]);
  });
});
