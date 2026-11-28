import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, extname, isAbsolute, join, resolve } from 'node:path';
import type { Config } from './config';
import { configDir, dataDir } from './paths';
import { writePrivateFile } from './privatefs';

/**
 * Exact API retrieval for libraries a small model can't know by heart (the SolidWorks API's
 * thousands of members, an internal SDK…). Fine-tuning teaches style; facts like signatures are
 * retrieved and put in front of the model verbatim.
 *
 * Sources (files or folders):
 *  - .NET XML documentation files (`SolidWorks.Interop.sldworks.xml` next to the interop DLLs, any `<doc><members>` file)
 *  - .json / .jsonl: [{ "name": "IModelDoc2.SaveAs3", "signature": "...", "summary": "...", "params": {...}, "returns": "...", "remarks": "..." }]
 *  - .md: one entry per heading (## IModelDoc2.SaveAs3), for hand-written notes
 * Configured in `[apiDocs] paths`, plus `.quail/apidocs/` in the project and `~/.config/quail/apidocs/`.
 */

export interface ApiEntry {
  /** Type.Member (or Type for a type) */
  key: string;
  /** Member (or type) name alone */
  name: string;
  /** The enclosing type, if a member */
  type?: string;
  kind: 'type' | 'method' | 'property' | 'field' | 'event' | 'doc';
  signature: string;
  summary: string;
  params?: [string, string][];
  returns?: string;
  remarks?: string;
  source: string;
}

// ── parsing ─────────────────────────────────────────────────────────────────

const ENTITIES: Record<string, string> = { '&lt;': '<', '&gt;': '>', '&amp;': '&', '&quot;': '"', '&apos;': "'" };

function shortCref(cref: string): string {
  const id = cref.replace(/^[A-Z]:/, '').replace(/\(.*$/, '');
  const parts = id.split('.');
  return parts.length > 1 ? parts.slice(-2).join('.') : id;
}

/** XML doc markup → plain text. */
export function cleanXml(s: string): string {
  return s
    .replace(/<see\s+(?:cref|langword|href)="([^"]+)"\s*\/>/g, (_, c: string) => shortCref(c))
    .replace(/<see\s+cref="([^"]+)"\s*>([\s\S]*?)<\/see>/g, (_, _c: string, t: string) => t)
    .replace(/<(?:paramref|typeparamref)\s+name="([^"]+)"\s*\/>/g, '$1')
    .replace(/<c>([\s\S]*?)<\/c>/g, '`$1`')
    .replace(/<code>([\s\S]*?)<\/code>/g, '\n```\n$1\n```\n')
    .replace(/<(?:para|br)\s*\/?>/g, '\n')
    .replace(/<\/para>/g, '\n')
    .replace(/<item>\s*/g, '\n- ')
    .replace(/<[^>]+>/g, '')
    .replace(/&(?:lt|gt|amp|quot|apos);/g, (e) => ENTITIES[e])
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n)))
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n\s*\n+/g, '\n\n')
    .split('\n')
    .map((l) => l.trim())
    .join('\n')
    .trim();
}

const CS_TYPES: Record<string, string> = {
  'System.String': 'string',
  'System.Int32': 'int',
  'System.Int16': 'short',
  'System.Int64': 'long',
  'System.Double': 'double',
  'System.Single': 'float',
  'System.Boolean': 'bool',
  'System.Object': 'object',
  'System.Byte': 'byte',
  'System.Void': 'void',
  'System.Decimal': 'decimal',
  'System.Char': 'char',
  'System.UInt32': 'uint',
  'System.UInt16': 'ushort',
  'System.UInt64': 'ulong',
};

function csType(t: string): string {
  let out = t.replace(/\{/g, '<').replace(/\}/g, '>').replace(/`+\d+/g, '');
  const byRef = out.endsWith('@');
  out = out.replace(/@$/, '');
  out = out.replace(/[\w.]+/g, (n) => CS_TYPES[n] ?? n.split('.').pop()!);
  return byRef ? `ref ${out}` : out;
}

/** Split a doc-id parameter list on top-level commas. */
function splitParams(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of s) {
    if (ch === '{' || ch === '[' || ch === '(') depth++;
    if (ch === '}' || ch === ']' || ch === ')') depth--;
    if (ch === ',' && depth === 0) {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

export function parseXmlDocs(xml: string, source: string): ApiEntry[] {
  const out: ApiEntry[] = [];
  const re = /<member\s+name="([^"]+)"\s*>([\s\S]*?)<\/member>/g;
  for (let m = re.exec(xml); m; m = re.exec(xml)) {
    const id = m[1];
    const body = m[2];
    const kindChar = id[0];
    const kind = ({ T: 'type', M: 'method', P: 'property', F: 'field', E: 'event' } as const)[kindChar as 'T'];
    if (!kind) continue;
    const full = id.slice(2);
    const paren = full.indexOf('(');
    const path = (paren >= 0 ? full.slice(0, paren) : full).replace(/`+\d+/g, '');
    const parts = path.split('.');
    const tag = (t: string) => {
      const x = new RegExp(`<${t}>([\\s\\S]*?)</${t}>`).exec(body);
      return x ? cleanXml(x[1]) : undefined;
    };
    const params: [string, string][] = [];
    const pre = /<param\s+name="([^"]+)"\s*>([\s\S]*?)<\/param>/g;
    for (let p = pre.exec(body); p; p = pre.exec(body)) params.push([p[1], cleanXml(p[2])]);

    let name = parts.at(-1)!;
    let type = kind === 'type' ? undefined : parts.at(-2);
    let signature: string;
    if (kind === 'type') signature = `${parts.slice(0, -1).join('.')}.${name}`.replace(/^\./, '');
    else {
      if (name === '#ctor') name = type ?? name;
      const types = paren >= 0 ? splitParams(full.slice(paren + 1, full.lastIndexOf(')'))) : [];
      const args = types.map((t, i) => `${csType(t)}${params[i] ? ` ${params[i][0]}` : ''}`);
      signature = `${type}.${name}${kind === 'method' || paren >= 0 ? `(${args.join(', ')})` : ''}`;
      if (kind === 'property' || kind === 'field') signature = `${kind} ${signature}`;
    }
    type = type?.replace(/`+\d+/g, '');
    out.push({
      key: type ? `${type}.${name}` : name,
      name,
      type,
      kind,
      signature,
      summary: tag('summary') ?? '',
      params: params.length ? params : undefined,
      returns: tag('returns') || tag('value'),
      remarks: tag('remarks'),
      source,
    });
  }
  return out;
}

export function parseJsonDocs(text: string, source: string): ApiEntry[] {
  const trimmed = text.trim();
  const rows: Record<string, unknown>[] = trimmed.startsWith('[')
    ? (JSON.parse(trimmed) as Record<string, unknown>[])
    : trimmed
        .split('\n')
        .filter((l) => l.trim())
        .map((l) => JSON.parse(l) as Record<string, unknown>);
  const str = (v: unknown) =>
    typeof v === 'string' ? v : v === undefined || v === null ? undefined : JSON.stringify(v);
  return rows
    .filter((r) => typeof r.name === 'string')
    .map((r) => {
      const key = String(r.name);
      const parts = key.split('.');
      const params = Array.isArray(r.params)
        ? (r.params as { name: string; description?: string; type?: string }[]).map(
            (p) => [p.name, [p.type, p.description].filter(Boolean).join(' — ')] as [string, string],
          )
        : r.params && typeof r.params === 'object'
          ? Object.entries(r.params as Record<string, string>)
          : undefined;
      return {
        key,
        name: parts.at(-1)!,
        type: parts.length > 1 ? parts.at(-2) : undefined,
        kind: ((r.kind as ApiEntry['kind']) ?? (parts.length > 1 ? 'method' : 'type')) as ApiEntry['kind'],
        signature: str(r.signature) ?? key,
        summary: str(r.summary ?? r.description) ?? '',
        params,
        returns: str(r.returns),
        remarks:
          [str(r.remarks), r.example ? `Example:\n${str(r.example)}` : undefined].filter(Boolean).join('\n\n') ||
          undefined,
        source,
      };
    });
}

export function parseMarkdownDocs(md: string, source: string): ApiEntry[] {
  const out: ApiEntry[] = [];
  const sections = md.split(/^#{1,4}\s+/m).slice(1);
  for (const s of sections) {
    const nl = s.indexOf('\n');
    const heading = (nl < 0 ? s : s.slice(0, nl)).trim().replace(/`/g, '');
    const body = nl < 0 ? '' : s.slice(nl + 1).trim();
    const key = heading.replace(/\(.*$/, '').trim();
    const parts = key.split('.');
    out.push({
      key,
      name: parts.at(-1)!,
      type: parts.length > 1 ? parts.at(-2) : undefined,
      kind: 'doc',
      signature: heading,
      summary: body.slice(0, 4000),
      source,
    });
  }
  return out;
}

// ── index ───────────────────────────────────────────────────────────────────

const DOC_EXTS = new Set(['.xml', '.json', '.jsonl', '.md']);

function expand(p: string, cwd: string): string {
  const home = p.startsWith('~') ? join(homedir(), p.slice(1)) : p;
  return isAbsolute(home) ? home : resolve(cwd, home);
}

export function docSources(config: Config, cwd: string): string[] {
  const roots = [
    ...(config.apiDocs?.paths ?? []).map((p) => expand(p, cwd)),
    join(cwd, '.quail', 'apidocs'),
    join(configDir(), 'apidocs'),
  ];
  const files: string[] = [];
  for (const r of roots) {
    try {
      const st = statSync(r);
      if (st.isFile()) files.push(r);
      else if (st.isDirectory())
        for (const f of readdirSync(r, { recursive: true, encoding: 'utf8' }))
          if (DOC_EXTS.has(extname(f).toLowerCase())) files.push(join(r, f));
    } catch {}
  }
  return [...new Set(files)];
}

/** Doc files above this are skipped: reading one would stall the turn and hold the whole file in memory. */
const MAX_DOC_BYTES = 50 * 1024 * 1024;

function parseFile(path: string): ApiEntry[] {
  const st = statSync(path);
  if (!st.isFile() || st.size > MAX_DOC_BYTES) return [];
  const cacheDir = join(dataDir(), 'apidocs-cache');
  const cachePath = join(cacheDir, `${createHash('sha1').update(path).digest('hex')}.json`);
  const stamp = `${st.size}:${st.mtimeMs}`;
  try {
    const c = JSON.parse(readFileSync(cachePath, 'utf8')) as { stamp: string; entries: ApiEntry[] };
    if (c.stamp === stamp) return c.entries;
  } catch {}
  const text = readFileSync(path, 'utf8');
  const source = basename(path);
  const ext = extname(path).toLowerCase();
  let entries: ApiEntry[] = [];
  try {
    if (ext === '.xml') entries = /<members>/.test(text) ? parseXmlDocs(text, source) : [];
    else if (ext === '.md') entries = parseMarkdownDocs(text, source);
    else entries = parseJsonDocs(text, source);
  } catch {
    entries = [];
  }
  try {
    writePrivateFile(cachePath, JSON.stringify({ stamp, entries }));
  } catch {}
  return entries;
}

const splitWords = (s: string) =>
  s
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 1);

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

export function formatEntry(e: ApiEntry, full = true): string {
  const lines = [`### ${e.signature}`];
  if (e.summary) lines.push(e.summary);
  if (full && e.params?.length) lines.push('Parameters:', ...e.params.map(([n, d]) => `- ${n}: ${d}`));
  if (full && e.returns) lines.push(`Returns: ${e.returns}`);
  if (full && e.remarks) lines.push(`Remarks: ${e.remarks.length > 1500 ? `${e.remarks.slice(0, 1500)}…` : e.remarks}`);
  return lines.join('\n');
}

const indexes = new Map<string, ApiIndex>();

/** The merged index for this project (built once per process; parsed files are cached on disk). */
export function apiIndex(config: Config, cwd: string): ApiIndex | undefined {
  const files = docSources(config, cwd);
  if (!files.length) return undefined;
  const key = files.join('\n');
  let idx = indexes.get(key);
  if (!idx) {
    const entries: ApiEntry[] = [];
    for (const f of files) {
      try {
        entries.push(...parseFile(f));
      } catch {}
    }
    idx = new ApiIndex(entries);
    indexes.set(key, idx);
  }
  return idx.size ? idx : undefined;
}

export const hasApiDocs = (config: Config, cwd: string) => docSources(config, cwd).length > 0;

// ── automatic retrieval ─────────────────────────────────────────────────────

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
