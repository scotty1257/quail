/**
 * Parsing API documentation into entries:
 *  - .NET XML documentation files (`SolidWorks.Interop.sldworks.xml` next to the interop DLLs, any `<doc><members>` file)
 *  - .json / .jsonl: [{ "name": "IModelDoc2.SaveAs3", "signature": "...", "summary": "...", "params": {...}, "returns": "...", "remarks": "..." }]
 *  - .md: one entry per heading (## IModelDoc2.SaveAs3), for hand-written notes
 */

/** One documented type or member. */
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

/** Entries from a .NET XML documentation file (`<member name="M:Type.Method(...)">`). */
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

/** Entries from a JSON array or JSON Lines file of `{ name, signature, summary, params, returns, remarks }`. */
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

/**
 * The text after each heading (levels 1 to 4) that sits outside a fenced code block: a `# comment` in an example is
 * code, not a new entry. An unclosed fence runs to the end.
 */
function splitOnHeadings(md: string): string[] {
  const sections: string[] = [];
  let fence = '';
  for (const line of md.split('\n')) {
    const f = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (f) {
      if (!fence) fence = f;
      else if (f[0] === fence[0] && f.length >= fence.length && /^\s{0,3}[`~]+\s*$/.test(line)) fence = '';
    } else if (!fence && /^#{1,4}\s+/.test(line)) {
      sections.push(line.replace(/^#{1,4}\s+/, ''));
      continue;
    }
    if (sections.length) sections[sections.length - 1] += `\n${line}`;
  }
  return sections;
}

/** Entries from Markdown: one per heading, the heading as the signature and the section as the summary. */
export function parseMarkdownDocs(md: string, source: string): ApiEntry[] {
  const out: ApiEntry[] = [];
  const sections = splitOnHeadings(md);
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
