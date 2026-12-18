import { z } from 'zod';

/**
 * One conversation's mockups as plain data, and the pure functions that change them. Shared with the browser client,
 * so it imports no Node built-ins: bytes are measured with TextEncoder.
 */

/** A set's version letters, in order. */
export const LETTERS = ['A', 'B', 'C'] as const;
export type Letter = (typeof LETTERS)[number];
/** The most versions one set holds: enough to compare, few enough for a small model to keep apart. */
export const MAX_VERSIONS = LETTERS.length;
/** The widths a version is drawn at, in CSS pixels. */
export const WIDTHS = { phone: 390, tablet: 820, desktop: 1280 } as const;
export type WidthName = keyof typeof WIDTHS;
/** Measured on JSON.stringify(html) as UTF-8, so any stored version fits one mockup.html reply (MAX_FRAME_BYTES). */
export const MAX_VERSION_BYTES = 256 * 1024;
/** The whole store as saved with the session; past it the oldest sets are dropped. */
export const MAX_STORE_BYTES = 2 * 1024 * 1024;
/** The most sets a session holds (oldest dropped first), so the metadata clients get stays small. */
export const MAX_SETS = 20;
export const MAX_SET_NAME = 60;
/** CSS px of content drawn in a picture. */
export const MAX_PICTURE_HEIGHT = 2000;
/** The longer side of the PNG the model gets, as for a 3D snapshot, to keep prefill down. */
export const MODEL_PICTURE_SIDE = 1024;
/** Base64 characters of one picture answer. */
export const MAX_PICTURE_CHARS = 700_000;
export const MAX_OUTLINE_CHARS = 4000;
export const MAX_POINTED_TEXT = 60;
export const MAX_POINTED_PATH = 120;
export const MAX_TAG = 16;

export interface MockupVersion {
  letter: Letter;
  html: string;
  width: WidthName;
  changedAt: number;
}
/** A named set of versions, kept in letter order. */
export interface MockupSet {
  name: string;
  versions: MockupVersion[];
}
/** The element the owner pointed at in a version, as the mockup page reported it. */
export interface Pointed {
  set: string;
  letter: Letter;
  tag: string;
  text: string;
  path: string;
}
export interface MockupStore {
  /** Oldest first. */
  sets: MockupSet[];
  /** The version the pane shows. */
  open: { set: string; letter: Letter } | null;
  /** The owner's pick, by set name. */
  picks: Record<string, Letter>;
  pointed: Pointed | null;
}

/** A refusal whose message the model reads as written. */
export class MockupError extends Error {}

const encoder = new TextEncoder();
const utf8Bytes = (text: string) => encoder.encode(text).length;

/** A version's size as it travels: the UTF-8 bytes of its JSON string, escaping included. */
export const versionBytes = (html: string) => utf8Bytes(JSON.stringify(html));

/** The store's size as saved with the session. */
export const storeBytes = (s: MockupStore) => utf8Bytes(JSON.stringify(s));

export const emptyStore = (): MockupStore => ({ sets: [], open: null, picks: {}, pointed: null });

const letterSchema = z.enum(LETTERS);
const widthSchema = z.enum(Object.keys(WIDTHS) as [WidthName, ...WidthName[]]);
/**
 * Line breaks and other control characters. A set name goes into every <context> line about its set, so one with a
 * line break could add a line that reads as quail's own ("The user picked …").
 */
const CONTROL = /[\u0000-\u001f\u007f]/;
/** A pointed element's tag as stored: an HTML tag name, nothing a page could phrase as a sentence. */
const TAG = /^[a-z0-9-]*$/;
const setNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_SET_NAME)
  .refine((n) => !CONTROL.test(n), 'has a control character');
const openSchema = z.strictObject({ set: setNameSchema, letter: letterSchema }).nullable();

/** True when no letter appears twice. */
const uniqueLetters = (versions: { letter: Letter }[]) =>
  new Set(versions.map((v) => v.letter)).size === versions.length;

/**
 * The store as it may arrive from outside the engine (the saved session's column): strict, every cap checked, so a
 * damaged or hand-edited save is refused rather than trusted.
 */
export const mockupStoreSchema: z.ZodType<MockupStore> = z
  .strictObject({
    sets: z
      .array(
        z.strictObject({
          name: setNameSchema,
          versions: z
            .array(
              z.strictObject({
                letter: letterSchema,
                html: z.string().refine((h) => versionBytes(h) <= MAX_VERSION_BYTES, 'is over the size cap'),
                width: widthSchema,
                changedAt: z.number().finite(),
              }),
            )
            .min(1)
            .max(MAX_VERSIONS)
            .refine(uniqueLetters, 'has a letter twice'),
        }),
      )
      .max(MAX_SETS),
    open: openSchema,
    picks: z.record(z.string(), letterSchema),
    pointed: z
      .strictObject({
        set: setNameSchema,
        letter: letterSchema,
        tag: z.string().max(MAX_TAG).regex(TAG),
        text: z.string().max(MAX_POINTED_TEXT),
        path: z.string().max(MAX_POINTED_PATH),
      })
      .nullable(),
  })
  .superRefine((s, ctx) => {
    for (const problem of danglingNames(s)) ctx.addIssue({ code: 'custom', message: problem });
  })
  .refine((s) => storeBytes(s) <= MAX_STORE_BYTES, 'is over the size cap');

/**
 * What in a store refers to nothing, for the load schema: two sets whose names differ only in case (findSet could
 * reach only one), and an open version, a pointed element or a pick naming a set or version the store doesn't have.
 */
function danglingNames(s: MockupStore): string[] {
  const problems: string[] = [];
  const names = new Set<string>();
  for (const set of s.sets) {
    const key = set.name.toLowerCase();
    if (names.has(key)) problems.push(`two sets are called ${set.name}`);
    names.add(key);
  }
  const exists = (name: string, letter: Letter) =>
    s.sets.some((set) => set.name === name && set.versions.some((v) => v.letter === letter));
  if (s.open && !exists(s.open.set, s.open.letter)) problems.push('open names a version that is not there');
  if (s.pointed && !exists(s.pointed.set, s.pointed.letter)) problems.push('pointed names a version that is not there');
  for (const [name, letter] of Object.entries(s.picks))
    if (!exists(name, letter)) problems.push('a pick names a version that is not there');
  return problems;
}

/** What clients get: no HTML. */
export interface MockupSummary {
  sets: { name: string; versions: { letter: Letter; width: WidthName; changedAt: number }[]; pick: Letter | null }[];
  open: { set: string; letter: Letter } | null;
}

export const mockupSummarySchema: z.ZodType<MockupSummary> = z.strictObject({
  sets: z
    .array(
      z.strictObject({
        name: setNameSchema,
        versions: z
          .array(z.strictObject({ letter: letterSchema, width: widthSchema, changedAt: z.number().finite() }))
          .max(MAX_VERSIONS),
        pick: letterSchema.nullable(),
      }),
    )
    .max(MAX_SETS),
  open: openSchema,
});

/** The owner's pick for a set; own keys only, so a set named "constructor" has none. */
const pickOf = (s: MockupStore, name: string): Letter | undefined =>
  Object.hasOwn(s.picks, name) ? s.picks[name] : undefined;

export function summaryOf(s: MockupStore): MockupSummary {
  return {
    sets: s.sets.map((set) => ({
      name: set.name,
      versions: set.versions.map(({ letter, width, changedAt }) => ({ letter, width, changedAt })),
      pick: pickOf(s, set.name) ?? null,
    })),
    open: s.open && { ...s.open },
  };
}

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** The set with this name, matched trimmed and case-insensitively. */
export function findSet(s: MockupStore, name: string): MockupSet | undefined {
  return s.sets.find((set) => sameName(set.name, name));
}

/** "A", "A and B", "A, B and C". */
function listWords(words: readonly string[]): string {
  if (words.length <= 1) return words.join('');
  return `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`;
}

const lettersOf = (set: MockupSet) => set.versions.map((v) => v.letter);

/** The set by name, or a MockupError naming the sets there are. */
function requireSet(s: MockupStore, name: string): MockupSet {
  const set = findSet(s, name);
  if (set) return set;
  if (!s.sets.length) throw new MockupError('No mockups yet. Show one first.');
  throw new MockupError(
    `There is no set called ${name.trim()}. The sets are: ${s.sets.map((x) => x.name).join(', ')}.`,
  );
}

/** The version by letter, or a MockupError naming the set's letters. */
function requireVersion(set: MockupSet, letter: string): MockupVersion {
  const version = set.versions.find((v) => v.letter === letter);
  if (version) return version;
  throw new MockupError(`${set.name} has ${listWords(lettersOf(set))}, not ${letter}.`);
}

/**
 * A version by set name and letter, for look: a set with one version needs no letter. A MockupError names the sets
 * or the letters there are.
 */
export function versionOf(s: MockupStore, name: string, letter?: Letter): { set: MockupSet; version: MockupVersion } {
  checkLetter(letter);
  const set = requireSet(s, name);
  if (letter === undefined && set.versions.length > 1)
    throw new MockupError(`Give version: ${set.name} has ${listWords(lettersOf(set))}.`);
  return { set, version: requireVersion(set, letter ?? set.versions[0].letter) };
}

function checkLetter(letter: string | undefined): asserts letter is Letter | undefined {
  if (letter !== undefined && !(LETTERS as readonly string[]).includes(letter))
    throw new MockupError('Versions are A, B or C.');
}

/** A set name as stored: trimmed, and refused when empty or too long. */
function checkName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) throw new MockupError('Give name, the set this version belongs to, like "login form".');
  if (CONTROL.test(trimmed))
    throw new MockupError(
      'A set name can\'t contain line breaks or control characters. Use a short name on one line, like "login form".',
    );
  if (trimmed.length > MAX_SET_NAME)
    throw new MockupError(`A set name can be at most ${MAX_SET_NAME} characters. Use a shorter name.`);
  return trimmed;
}

function checkHtml(html: string): void {
  if (!html.trim()) throw new MockupError('Give html, the whole page for this version.');
  const bytes = versionBytes(html);
  if (bytes > MAX_VERSION_BYTES)
    throw new MockupError(
      `That page is ${Math.ceil(bytes / 1024)} KiB; one version can be at most ${MAX_VERSION_BYTES / 1024} KiB. Make it smaller: shorter CSS, fewer repeated items, no embedded images.`,
    );
}

/** The store without these sets: their picks gone, and open and pointed cleared when they were in one. */
function withoutSets(s: MockupStore, names: Set<string>): MockupStore {
  const picks = Object.fromEntries(Object.entries(s.picks).filter(([name]) => !names.has(name)));
  return {
    sets: s.sets.filter((set) => !names.has(set.name)),
    open: s.open && names.has(s.open.set) ? null : s.open,
    picks,
    pointed: s.pointed && names.has(s.pointed.set) ? null : s.pointed,
  };
}

/** Drops the oldest sets other than `keep` until the store is within MAX_SETS and MAX_STORE_BYTES. */
function pruned(s: MockupStore, keep: string): { store: MockupStore; dropped: string[] } {
  let store = s;
  const dropped: string[] = [];
  while (store.sets.length > MAX_SETS || storeBytes(store) > MAX_STORE_BYTES) {
    const oldest = store.sets.find((set) => set.name !== keep);
    if (!oldest) break;
    dropped.push(oldest.name);
    store = withoutSets(store, new Set([oldest.name]));
  }
  return { store, dropped };
}

/**
 * Adds or replaces a version; the new one is opened. With no letter it takes the set's first free one, and a full set
 * is refused. Drops oldest sets past MAX_SETS or MAX_STORE_BYTES. A MockupError says what was wrong, and the store
 * is unchanged.
 */
export function showVersion(
  s: MockupStore,
  a: { name: string; html: string; version?: Letter; width?: WidthName; now: number },
): { store: MockupStore; letter: Letter; replaced: boolean; count: number; dropped: string[] } {
  checkLetter(a.version);
  const name = checkName(a.name);
  checkHtml(a.html);
  const existing = findSet(s, name);
  const set: MockupSet = existing ?? { name, versions: [] };
  const used = lettersOf(set);
  const letter = a.version ?? LETTERS.find((l) => !used.includes(l));
  if (!letter)
    throw new MockupError(
      `${set.name} already has ${listWords(LETTERS)}. Give version to replace one, or remove one first.`,
    );
  const old = set.versions.find((v) => v.letter === letter);
  const version: MockupVersion = { letter, html: a.html, width: a.width ?? old?.width ?? 'desktop', changedAt: a.now };
  const versions = [...set.versions.filter((v) => v.letter !== letter), version].sort((x, y) =>
    x.letter.localeCompare(y.letter),
  );
  const next: MockupSet = { name: set.name, versions };
  const sets = existing ? s.sets.map((x) => (x === existing ? next : x)) : [...s.sets, next];
  const { store, dropped } = pruned({ ...s, sets, open: { set: set.name, letter } }, set.name);
  return { store, letter, replaced: !!old, count: versions.length, dropped };
}

/**
 * Removes one version, or the whole set when no letter is given (or its last version goes). Returns the words for
 * what went: "login form B", or "login form (2 versions)".
 */
export function removeMockup(s: MockupStore, name: string, letter?: Letter): { store: MockupStore; removed: string } {
  checkLetter(letter);
  const set = requireSet(s, name);
  if (letter !== undefined) requireVersion(set, letter);
  if (letter === undefined || set.versions.length === 1) {
    const n = set.versions.length;
    const removed = letter ? `${set.name} ${letter}` : `${set.name} (${n} ${n === 1 ? 'version' : 'versions'})`;
    return { store: withoutSets(s, new Set([set.name])), removed };
  }
  const next: MockupSet = { name: set.name, versions: set.versions.filter((v) => v.letter !== letter) };
  const here = (x: { set: string; letter: Letter } | null) => x !== null && x.set === set.name && x.letter === letter;
  const picks = { ...s.picks };
  if (picks[set.name] === letter) delete picks[set.name];
  return {
    store: {
      sets: s.sets.map((x) => (x === set ? next : x)),
      open: here(s.open) ? null : s.open,
      picks,
      pointed: here(s.pointed) ? null : s.pointed,
    },
    removed: `${set.name} ${letter}`,
  };
}

/** Opens a version in the pane; a MockupError for one that doesn't exist. */
export function openVersion(s: MockupStore, set: string, letter: Letter): MockupStore {
  checkLetter(letter);
  const found = requireSet(s, set);
  requireVersion(found, letter);
  return { ...s, open: { set: found.name, letter } };
}

/** Records the owner's pick for a set; a MockupError for a version that doesn't exist. */
export function pickVersion(s: MockupStore, set: string, letter: Letter): MockupStore {
  checkLetter(letter);
  const found = requireSet(s, set);
  requireVersion(found, letter);
  return { ...s, picks: { ...s.picks, [found.name]: letter } };
}

/** Text on one line, cut to `max` characters. */
const oneLine = (text: string, max: number) => text.replace(/\s+/g, ' ').trim().slice(0, max);

/**
 * Records the element the owner pointed at. Its tag, text and path come from the mockup page, which the model wrote,
 * so they are cut and flattened to one line, and the tag keeps only the characters a tag name has.
 */
export function pointAt(s: MockupStore, p: Pointed): MockupStore {
  checkLetter(p.letter);
  const found = requireSet(s, p.set);
  requireVersion(found, p.letter);
  return {
    ...s,
    pointed: {
      set: found.name,
      letter: p.letter,
      tag: oneLine(p.tag, MAX_TAG)
        .toLowerCase()
        .replace(/[^a-z0-9-]/g, ''),
      text: oneLine(p.text, MAX_POINTED_TEXT),
      path: oneLine(p.path, MAX_POINTED_PATH),
    },
  };
}

/** The list action's words: each set, its letters and widths, and the owner's pick. */
export function describeStore(s: MockupStore): string {
  if (!s.sets.length) return 'No mockups yet.';
  const lines = s.sets.map((set) => {
    const versions = set.versions.map((v) => `${v.letter} (${v.width})`).join(', ');
    const pick = pickOf(s, set.name);
    return `- ${set.name}: ${versions}${pick ? `; picked by the user: ${pick}` : ''}`;
  });
  const open = s.open ? [`Open in the Mockups pane: ${s.open.set} ${s.open.letter}`] : [];
  return [`Mockups (${s.sets.length} ${s.sets.length === 1 ? 'set' : 'sets'}):`, ...lines, ...open].join('\n');
}

/** 'Login form!' → 'login-form'; nothing left → 'mockup'. Lowercase letters, digits and hyphens only. */
export function safeFileName(name: string): string {
  const ascii = name.normalize('NFKD').replace(/[̀-ͯ]/g, '');
  const safe = ascii
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_SET_NAME)
    .replace(/-+$/, '');
  return safe || 'mockup';
}

/** Where Keep saves a version unless the owner types another path: 'mockups/login-form-b.html'. */
export function defaultKeepPath(set: string, letter: Letter): string {
  return `mockups/${safeFileName(set)}-${letter.toLowerCase()}.html`;
}
