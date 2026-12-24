import { withoutBrackets } from '../util/symbol';
import { type ApiIndex, formatEntry } from './apiindex';
import type { ApiEntry } from './parse';

/*
 * Retrieval without a tool call: docs for the API names in a message, and the real members for a "no such member"
 * error, put in front of the model before it guesses.
 */

/** What looks like an API name in prose or code: dotted paths, CamelCase, `IInterface` and camelCase words. */
const IDENT = /\b(?:[A-Z]\w*\.)+[A-Za-z_]\w*|\b[A-Z][a-z0-9]+[A-Z]\w*|\bI[A-Z][A-Za-z0-9]+\b|\b[a-z]+[A-Z]\w*\b/g;

/** Docs for API names mentioned in `text` (exact matches only, unambiguous ones first). */
export function relatedDocs(idx: ApiIndex, text: string, max = 4, maxChars = 3500): string {
  const seen = new Set<string>();
  const picked: ApiEntry[] = [];
  for (const m of text.match(IDENT) ?? []) {
    if (seen.has(m)) continue;
    seen.add(m);
    const hits = idx.exact(m);
    // A bare name defined on many types (Save, Name…) is too vague to inject.
    if (!hits.length || (hits.length > 2 && !m.includes('.'))) continue;
    for (const h of hits.slice(0, 2)) if (!picked.includes(h) && h.kind !== 'type') picked.push(h);
    if (!hits.some((h) => h.kind !== 'type') && hits[0]) picked.push(hits[0]);
    if (picked.length >= max) break;
  }
  let out = '';
  for (const e of picked.slice(0, max)) {
    const block = formatEntry(e);
    if (out.length + block.length > maxChars) break;
    out += (out ? '\n\n' : '') + block;
  }
  return out;
}

/** Edit distance between two names, ignoring case. */
function distance(a: string, b: string): number {
  a = a.toLowerCase();
  b = b.toLowerCase();
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return row[b.length];
}

/** The documented members of `type` whose names are nearest to `member`, one per line. */
function closestMembers(idx: ApiIndex, type: string, member: string): string {
  return [...idx.members(type)]
    .sort((a, b) => distance(a.name, member) - distance(b.name, member))
    .slice(0, 6)
    .map((e) => `- ${e.signature}${e.summary ? ` — ${e.summary.split('\n')[0].slice(0, 120)}` : ''}`)
    .join('\n');
}

/**
 * `asked` as the docs write a name: without type arguments, end punctuation and the `M:` of a C# documentation ID, and
 * with `.` for `::`, `->` and `#`.
 */
const plainName = (asked: string) =>
  withoutBrackets(asked)
    .replace(/^[TMPFE]:(?!:)/, '')
    .replace(/::|->|#/g, '.')
    .replace(/[^\p{L}\p{N}_$]+$/u, '');

/** The entries the docs have by the name `asked`, on the type it names when it names one. */
function namedEntries(idx: ApiIndex, asked: string): ApiEntry[] {
  const [name, type] = asked.toLowerCase().split('.').reverse();
  const own = type ? idx.members(type).filter((e) => e.name.toLowerCase() === name) : [];
  if (own.length) return own;
  const named = idx.exact(asked);
  return !type || named[0]?.kind === 'type' ? named : [];
}

/** A plain word (`saves`, `Fillet`), as opposed to a name made of several (`SaveAs3`, `IDoc`). */
const PLAIN_WORD = /^\p{Lu}?\p{Ll}+$/u;

/**
 * What the docs have for `query`: `type` when it names a type whose members they list, else the entries. When it is a
 * name they don't have, `note` says so and what the entries are instead: without it the model takes the Save of
 * another type for the one it asked about (#379). A type can inherit a member the docs list only on its base, so the
 * note speaks of the docs, not of the type.
 */
export function lookUp(
  idx: ApiIndex,
  query: string,
  limit: number,
): { type?: string; note?: string; entries: ApiEntry[] } {
  const given = query.replace(/\(.*$/s, '').trim();
  const asked = plainName(given);
  const entries = idx.search(query, limit);
  if (!asked || /\s/.test(asked)) return { entries }; // keywords, not a name
  const [name, type] = asked.split('.').reverse();
  if (!type && idx.hasType(name)) return { type: name, entries: [] };
  for (const written of [given, asked]) {
    const found = namedEntries(idx, written);
    if (found.length) return { entries: found.slice(0, limit) };
  }
  if (idx.hasType(name)) return { type: name, entries: [] };
  // The type's own members first: a small model takes the first entry, and another type's is not on the object it has.
  const own =
    type && idx.hasType(type) ? `Closest documented members of ${type}:\n${closestMembers(idx, type, name)}` : '';
  const elsewhere = type ? idx.exact(name) : [];
  const others = elsewhere.length ? `Other types have a member named "${name}":` : '';
  if (own || others)
    return {
      note: `The API docs have no "${asked}". ${[own, others].filter(Boolean).join('\n\n')}`,
      entries: elsewhere.slice(0, limit),
    };
  if (!entries.length || PLAIN_WORD.test(asked)) return { entries };
  return { note: `Nothing in the API docs is named "${asked}". Closest entries:`, entries };
}

const MISSING_MEMBER = [
  /'([\w.]+)' does not contain a definition for '(\w+)'/g, // C# CS1061 / CS0117
  /Property '(\w+)' does not exist on type '([\w.<>]+)'/g, // TypeScript (member first)
  /'([\w.]+)' object has no attribute '(\w+)'/g, // Python
  /no (?:field or )?method (?:named )?`?(\w+)`? found for (?:struct|enum|type) `([\w:]+)/g, // Rust (member first)
];

/** For "X has no member Y" errors on documented types, list the real members closest to Y. */
export function missingMemberHints(idx: ApiIndex, errors: string, maxChars = 2500): string {
  const out: string[] = [];
  MISSING_MEMBER.forEach((re, i) => {
    re.lastIndex = 0;
    for (let m = re.exec(errors); m; m = re.exec(errors)) {
      const [type, member] = i === 1 || i === 3 ? [m[2], m[1]] : [m[1], m[2]];
      const t = type.split(/[.:]/).pop()!;
      if (!idx.hasType(t)) continue;
      const block = `${t} has no member "${member}". Closest documented members:\n${closestMembers(idx, t, member)}`;
      if (!out.includes(block)) out.push(block);
    }
  });
  const text = out.join('\n\n');
  return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
}
