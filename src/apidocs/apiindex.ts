import type { ApiEntry } from './parse';

/** Lower-case words of an identifier or sentence, camelCase split (`SaveAs3` → save, as3). */
const splitWords = (s: string) =>
  s
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 1);

/** Exact lookups by key, name and type, plus a word index for ranked search. */
export class ApiIndex {
  readonly entries: ApiEntry[];
  private byKey = new Map<string, ApiEntry[]>();
  private byName = new Map<string, ApiEntry[]>();
  private byType = new Map<string, ApiEntry[]>();
  private postings = new Map<string, number[]>();

  constructor(entries: ApiEntry[]) {
    this.entries = entries;
    // In place: copying the list on every insert made a big doc set (thousands of overloads of one name) quadratic.
    const push = (m: Map<string, ApiEntry[]>, k: string, e: ApiEntry) => {
      const list = m.get(k);
      if (list) list.push(e);
      else m.set(k, [e]);
    };
    entries.forEach((e, i) => {
      push(this.byKey, e.key.toLowerCase(), e);
      push(this.byName, e.name.toLowerCase(), e);
      if (e.type) push(this.byType, e.type.toLowerCase(), e);
      for (const w of new Set([...splitWords(e.key), ...splitWords(e.summary).slice(0, 40)])) {
        const list = this.postings.get(w);
        if (list) list.push(i);
        else this.postings.set(w, [i]);
      }
    });
  }

  get size() {
    return this.entries.length;
  }

  hasType(t: string) {
    return this.byType.has(t.toLowerCase());
  }

  /** Exact lookups only: "Type.Member", "Member" (if unambiguous enough) or "Type". */
  exact(q: string): ApiEntry[] {
    const k = q.replace(/\(.*$/, '').trim().toLowerCase();
    const key = this.byKey.get(k);
    if (key?.length) return key;
    // Namespaced ids: keep the last two parts.
    const tail = k.split('.').slice(-2).join('.');
    if (tail !== k && this.byKey.get(tail)?.length) return this.byKey.get(tail)!;
    return this.byName.get(k.split('.').pop()!) ?? [];
  }

  members(type: string): ApiEntry[] {
    return this.byType.get(type.toLowerCase()) ?? [];
  }

  search(query: string, limit = 5): ApiEntry[] {
    const exact = this.exact(query);
    if (exact.length) return exact.slice(0, limit);
    const words = splitWords(query);
    if (!words.length) return [];
    const scores = new Map<number, number>();
    for (const w of words) {
      const list = this.postings.get(w);
      if (!list) continue;
      const idf = Math.log(1 + this.entries.length / list.length);
      for (const i of list)
        scores.set(i, (scores.get(i) ?? 0) + idf * (splitWords(this.entries[i].key).includes(w) ? 3 : 1));
    }
    return [...scores]
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit)
      .map(([i]) => this.entries[i]);
  }
}

/** An entry as Markdown for the model: signature heading, summary and, when `full`, parameters, returns, remarks. */
export function formatEntry(e: ApiEntry, full = true): string {
  const lines = [`### ${e.signature}`];
  if (e.summary) lines.push(e.summary);
  if (full && e.params?.length) lines.push('Parameters:', ...e.params.map(([n, d]) => `- ${n}: ${d}`));
  if (full && e.returns) lines.push(`Returns: ${e.returns}`);
  if (full && e.remarks) lines.push(`Remarks: ${e.remarks.length > 1500 ? `${e.remarks.slice(0, 1500)}…` : e.remarks}`);
  return lines.join('\n');
}
