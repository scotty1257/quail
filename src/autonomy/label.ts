/** Whose words are in a text. Code sets it from where the text came from, never from what it says. */
export type Writer =
  | 'owner'
  | 'quail'
  /** The address of a mail, when code can stand behind the person, not only behind the domain. */
  | `mail:${string}`
  /** Somebody at this domain: the receiving server proved the domain (DMARC), and nothing proves who there wrote it. */
  | `domain:${string}`
  /** The number or address a message came from. */
  | `message:${string}`
  /** The organiser an event names. Nothing proves it, so no grant for sending may name one (offer.ts). */
  | `event:${string}`
  | `site:${string}`
  | `app:${string}`
  | `mcp:${string}`
  /** Something quail remembered. Who first said it is not kept. */
  | 'memory'
  | 'unknown';

/** What private data a text can hold. The first seven are the switches in `[share]`. */
export const DATA_KINDS = [
  'calendar',
  'mail',
  'messages',
  'screenText',
  'screenImages',
  'audio',
  'files',
  'memory',
  'other',
] as const;
export type DataKind = (typeof DATA_KINDS)[number];

/** For each private kind in a text: who has seen all of that kind in it already, in lower case. [] is the owner alone. */
export type Holds = { readonly [K in DataKind]?: readonly string[] };

export interface Label {
  /** Everyone who wrote some of it. Never empty: an empty list is read as unknown (asRead). */
  readonly writers: readonly Writer[];
  /** The private data in it. {} is public: anyone may see it. */
  readonly holds: Holds;
}

export const OWNER_SAID: Label = { writers: ['owner'], holds: {} };
export const QUAIL_SAID: Label = { writers: ['quail'], holds: {} };
/** Anything quail can't account for. No grant for sending covers it. */
export const UNLABELLED: Label = { writers: ['unknown'], holds: { other: [] } };

/** More writers than this are kept as 'unknown', so a label stays one short row. */
export const MOST_WRITERS = 24;

/**
 * A label as everything here reads it. One that names no writers says nothing of where its text came from, as when a
 * tool made it from no rows, so it is unlabelled, and still holds what it says it holds.
 */
const asRead = (l: Label): Label =>
  l.writers.length ? l : { writers: UNLABELLED.writers, holds: { ...l.holds, ...UNLABELLED.holds } };

/** The private kinds in a text. */
export function kindsIn(l: Label): DataKind[] {
  const { holds } = asRead(l);
  return DATA_KINDS.filter((k) => holds[k] !== undefined);
}

/** Two texts put together: every writer, every kind, and for each kind only the readers who saw it in both. */
export function joinTwo(one: Label, other: Label): Label {
  const [a, b] = [asRead(one), asRead(other)];
  const holds: { [K in DataKind]?: readonly string[] } = {};
  for (const kind of DATA_KINDS) {
    const [x, y] = [a.holds[kind], b.holds[kind]];
    const readers = x && y ? x.filter((r) => y.includes(r)) : (x ?? y);
    if (readers) holds[kind] = readers;
  }
  return { writers: [...new Set([...a.writers, ...b.writers])].sort(), holds };
}

/** The label of texts put together. It only ever gets stricter. */
export function join(first: Label, ...more: readonly Label[]): Label {
  const all = more.reduce(joinTwo, asRead(first));
  return all.writers.length <= MOST_WRITERS ? all : { ...all, writers: ['unknown'] };
}

/** The writers who are neither the owner nor quail. */
export const others = (l: Label): Writer[] => asRead(l).writers.filter((w) => w !== 'owner' && w !== 'quail');

/** The private kinds in it that somebody among `people` has not seen all of. */
export function unseenBy(l: Label, people: readonly string[]): DataKind[] {
  const { holds } = asRead(l);
  return kindsIn(l).filter((k) => people.some((p) => !holds[k]?.includes(p.toLowerCase())));
}

const WRITER = /^(?:owner|quail|memory|unknown|(?:mail|domain|message|event|site|app|mcp):\S{1,320})$/;
const isList = (v: unknown, ok: (s: string) => boolean): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === 'string' && ok(x));

/**
 * A saved label. What can't be read is UNLABELLED, never clean. When only a part can't be read, the private kinds it names
 * still count: a chat is held to 'mail' and not to 'other', so without them a save would let it do more than before.
 */
export function parseLabel(text: string | null | undefined): Label {
  try {
    const { writers, holds } = JSON.parse(text ?? '') as { writers?: unknown; holds?: unknown };
    if (typeof holds !== 'object' || holds === null || Array.isArray(holds)) return UNLABELLED;
    const known = (k: string) => (DATA_KINDS as readonly string[]).includes(k);
    const readable =
      isList(writers, (w) => WRITER.test(w)) &&
      Object.entries(holds).every(([k, r]) => known(k) && isList(r, (x) => x === x.toLowerCase()));
    if (readable) return asRead({ writers: writers as Writer[], holds: holds as Holds });
    const named = Object.fromEntries(DATA_KINDS.filter((k) => Object.hasOwn(holds, k)).map((k) => [k, []]));
    return { writers: UNLABELLED.writers, holds: { ...named, ...UNLABELLED.holds } };
  } catch {
    return UNLABELLED;
  }
}
