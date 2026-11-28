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
      const members = idx.members(t);
      if (!members.length) continue;
      const close = [...members].sort((a, b) => distance(a.name, member) - distance(b.name, member)).slice(0, 6);
      const block = `${t} has no member "${member}". Closest documented members:\n${close.map((e) => `- ${e.signature}${e.summary ? ` — ${e.summary.split('\n')[0].slice(0, 120)}` : ''}`).join('\n')}`;
      if (!out.includes(block)) out.push(block);
    }
  });
  const text = out.join('\n\n');
  return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
}
