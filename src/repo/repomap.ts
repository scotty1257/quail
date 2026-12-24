import { statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { extname, join } from 'node:path';
import { readPlainFileSync } from '../util/plainfile';
import { MAX_MAPPED_FILES, codeMap as regexCodeMap } from './codemap';

/**
 * Repo map (the Aider approach): parse every source file with tree-sitter, pull out definitions
 * with their signatures, rank files by how often the rest of the repo references what they define,
 * and render the most important ones within a character budget. The model sees what exists, and
 * what it looks like, without reading every file. Falls back to the regex code map if tree-sitter
 * can't load.
 */

type TS = typeof import('@vscode/tree-sitter-wasm');
type Node = import('@vscode/tree-sitter-wasm').Node;

const require = createRequire(import.meta.url);

const GRAMMAR: Record<string, string> = {
  '.ts': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.tsx': 'tsx',
  '.js': 'javascript',
  '.jsx': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.py': 'python',
  '.go': 'go',
  '.rs': 'rust',
  '.cs': 'c-sharp',
  '.java': 'java',
  '.c': 'cpp',
  '.h': 'cpp',
  '.cc': 'cpp',
  '.cpp': 'cpp',
  '.hpp': 'cpp',
  '.rb': 'ruby',
  '.php': 'php',
  '.sh': 'bash',
  '.bash': 'bash',
};

/** Node types that define something worth listing, across the supported grammars. */
const DEFS = new Set([
  // TypeScript / JavaScript
  'function_declaration',
  'generator_function_declaration',
  'class_declaration',
  'abstract_class_declaration',
  'interface_declaration',
  'type_alias_declaration',
  'enum_declaration',
  'method_definition',
  'abstract_method_signature',
  // Python
  'function_definition',
  'class_definition',
  // Go
  'method_declaration',
  'type_spec',
  // Rust
  'function_item',
  'function_signature_item',
  'struct_item',
  'enum_item',
  'trait_item',
  'impl_item',
  'type_item',
  'mod_item',
  // C# / Java
  'struct_declaration',
  'record_declaration',
  'constructor_declaration',
  'property_declaration',
  'delegate_declaration',
  // C / C++
  'class_specifier',
  'struct_specifier',
  'enum_specifier',
  // Ruby / PHP
  'method',
  'singleton_method',
  'class',
  'module',
  'trait_declaration',
]);

/** Containers whose children are still "top level" (namespaces, export wrappers, impl/class bodies). */
const BODY_FIELDS = ['body', 'declarations'];

const MAX_BYTES = 300_000;

export interface Def {
  name: string;
  line: number;
  depth: number;
  signature: string;
  /** The name of the definition this one sits in (the class of a method), for `Class.member` lookups. */
  container?: string;
}

interface FileTags {
  defs: Def[];
  refs: Set<string>;
}

let ts: TS | undefined;
type Language = import('@vscode/tree-sitter-wasm').Language;

/**
 * Tree-sitter and each grammar load once per process, and callers that arrive while one loads share it. Loading
 * tree-sitter twice at once (two folders' maps starting together) left the first grammar parsing nothing.
 */
let loading: Promise<TS | undefined> | undefined;
const languages = new Map<string, Promise<Language | undefined>>();

function init(): Promise<TS | undefined> {
  loading ??= (async () => {
    try {
      const mod = require('@vscode/tree-sitter-wasm') as TS;
      await mod.Parser.init();
      ts = mod;
    } catch {}
    return ts;
  })();
  return loading;
}

function language(name: string): Promise<Language | undefined> {
  let lang = languages.get(name);
  if (!lang) {
    lang = ts!.Language.load(require.resolve(`@vscode/tree-sitter-wasm/wasm/tree-sitter-${name}.wasm`)).catch(
      () => undefined,
    );
    languages.set(name, lang);
  }
  return lang;
}

function nameOf(n: Node): string | undefined {
  const field = n.childForFieldName('name') ?? n.childForFieldName('declarator');
  if (field) {
    // C/C++ declarators nest: int *foo(int) → function_declarator → identifier
    let d: Node | null = field;
    while (d && !/identifier|name$/.test(d.type) && d.childForFieldName('declarator'))
      d = d.childForFieldName('declarator');
    const t = d?.text ?? field.text;
    return t.length <= 80 ? t : undefined;
  }
  if (n.type === 'impl_item') return n.childForFieldName('type')?.text;
  return undefined;
}

/** The definition's header: its text up to the body, on one line. */
function signatureOf(n: Node): string {
  const body = n.childForFieldName('body') ?? n.childForFieldName('accessors');
  let text = body ? n.text.slice(0, body.startIndex - n.startIndex) : n.text.split('\n')[0];
  text = text
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[{:=]\s*$/, '')
    .trim();
  return text.length > 140 ? `${text.slice(0, 137)}…` : text;
}

function walk(n: Node, depth: number, out: Def[], refs: Set<string>, container?: string) {
  for (const c of n.namedChildren) {
    if (!c) continue;
    if (DEFS.has(c.type)) {
      const name = nameOf(c);
      // Skip locals: only top-level definitions and members of top-level types.
      if (name && depth <= 1)
        out.push({ name, line: c.startPosition.row + 1, depth, signature: signatureOf(c), container });
      walk(c, depth + 1, out, refs, name ?? container);
      continue;
    }
    // `export const foo = (…) => …` and friends are definitions too.
    if (depth === 0 && c.type === 'variable_declarator') {
      const value = c.childForFieldName('value');
      const name = c.childForFieldName('name')?.text;
      if (name && value && /function|arrow_function/.test(value.type)) {
        const params = value.childForFieldName('parameters')?.text ?? '';
        out.push({
          name,
          line: c.startPosition.row + 1,
          depth,
          signature: `const ${name} = ${params.replace(/\s+/g, ' ')} =>`.slice(0, 140),
        });
      }
    }
    if (c.childCount === 0 || /identifier$/.test(c.type)) {
      if (/identifier/.test(c.type) && c.text.length >= 3) refs.add(c.text);
      continue;
    }
    // Wrappers (export statements, namespaces, decorated definitions, lexical declarations) don't add depth.
    const wrapper =
      /^(export_statement|program|namespace_declaration|file_scoped_namespace_declaration|declaration_list|decorated_definition|lexical_declaration|variable_declaration|ambient_declaration|module|internal_module|class_body|interface_body|enum_body|field_declaration_list|statement_block|block|impl_item|translation_unit|namespace_definition|source_file|compilation_unit|type_declaration)$/.test(
        c.type,
      );
    const inBody = BODY_FIELDS.some((f) => n.childForFieldName(f)?.id === c.id);
    walk(c, wrapper || inBody ? depth : depth + 2, out, refs, container);
  }
}

export async function tagFile(file: string, text: string): Promise<FileTags | undefined> {
  const grammar = GRAMMAR[extname(file).toLowerCase()];
  if (!grammar || !(await init())) return;
  const lang = await language(grammar);
  if (!lang) return;
  const parser = new ts!.Parser();
  try {
    parser.setLanguage(lang);
    const tree = parser.parse(text);
    if (!tree) return;
    const defs: Def[] = [];
    const refs = new Set<string>();
    walk(tree.rootNode, 0, defs, refs);
    tree.delete();
    return { defs, refs };
  } finally {
    parser.delete();
  }
}

interface RankedFile {
  file: string;
  defs: Def[];
}

export interface RepoIndex {
  /** symbol name → where it's defined */
  defs: Map<string, { file: string; line: number; signature: string; container?: string }[]>;
  /** Files with definitions, most-used first, and the character budget the map was built for. */
  ranked: RankedFile[];
  budget: number;
  /** The map of every file. */
  map: string;
}

const isSource = (f: string) =>
  !!GRAMMAR[extname(f).toLowerCase()] &&
  !/(^|\/)(vendor|third_party|node_modules|dist|build|fixtures?)\//.test(f) &&
  !/\.(min|d)\.\w+$/.test(f);
const isTest = (f: string) => /(^|\/)(test|tests|__tests__|spec)\/|[._-](test|spec)\.\w+$/.test(f);

/** Parse the project and build the ranked map. */
export async function buildRepoIndex(cwd: string, files: string[], budget = 7000): Promise<RepoIndex | undefined> {
  if (!(await init())) return;
  const tags = new Map<string, FileTags>();
  for (const f of files.filter(isSource).slice(0, MAX_MAPPED_FILES)) {
    let text: string;
    try {
      const p = join(cwd, f);
      if (statSync(p).size > MAX_BYTES) continue;
      text = readPlainFileSync(p).toString('utf8');
    } catch {
      continue;
    }
    const t = await tagFile(f, text).catch(() => undefined);
    if (t) tags.set(f, t);
  }

  const defs = new Map<string, { file: string; line: number; signature: string; container?: string }[]>();
  for (const [file, t] of tags)
    for (const d of t.defs)
      defs.set(d.name, [
        ...(defs.get(d.name) ?? []),
        { file, line: d.line, signature: d.signature, container: d.container },
      ]);

  // Rank: a file matters when other files use what it defines. Names defined everywhere (run, init…) carry little signal.
  const score = new Map<string, number>();
  const usedBy = new Map<string, number>();
  for (const [file, t] of tags)
    for (const r of t.refs)
      if (defs.has(r)) usedBy.set(r, (usedBy.get(r) ?? 0) + (defs.get(r)!.some((d) => d.file === file) ? 0 : 1));
  for (const [file, t] of tags) {
    let s = 1;
    for (const d of t.defs) {
      const n = usedBy.get(d.name) ?? 0;
      const spread = defs.get(d.name)!.length;
      if (n && spread <= 4) s += Math.log2(1 + n) / spread;
    }
    if (isTest(file)) s *= 0.2;
    score.set(file, s);
  }
  const ranked = [...tags.keys()]
    .sort((a, b) => score.get(b)! - score.get(a)! || a.localeCompare(b))
    .map((file) => ({ file, defs: tags.get(file)!.defs }));
  return { defs, ranked, budget, map: renderMap(ranked, budget) };
}

/** The map text: files in rank order with their signatures, then names only once `budget` characters are used. */
function renderMap(ranked: RankedFile[], budget: number): string {
  const blocks: string[] = [];
  let used = 0;
  let skipped = 0;
  for (const { file: f, defs: ds } of ranked) {
    if (!ds.length) continue;
    const lines = ds.slice(0, 40).map((d) => `${'  '.repeat(Math.min(d.depth, 2) + 1)}${d.line}: ${d.signature}`);
    if (ds.length > 40) lines.push(`    … ${ds.length - 40} more`);
    const block = `${f}\n${lines.join('\n')}`;
    if (used + block.length > budget) {
      // Out of room for signatures: still name the file and its top symbols on one line.
      const short = `${f}: ${ds
        .filter((d) => d.depth === 0)
        .slice(0, 8)
        .map((d) => d.name)
        .join(', ')}`;
      if (used + short.length > budget + 1500) {
        skipped++;
        continue;
      }
      blocks.push(short);
      used += short.length + 1;
      continue;
    }
    blocks.push(block);
    used += block.length + 1;
  }
  if (skipped) blocks.push(`… ${skipped} more files not shown (use grep or code_nav)`);
  return blocks.join('\n');
}

// One index per directory per process: a subagent's first message repeats its parent's map byte for byte, and a
// map built once is not worth parsing the repository again for.
const indexes = new Map<string, Promise<RepoIndex | undefined>>();
const ready = new Map<string, RepoIndex | undefined>();

export function prepareRepoIndex(cwd: string, files: () => string[]): Promise<RepoIndex | undefined> {
  let p = indexes.get(cwd);
  if (!p) {
    p = buildRepoIndex(cwd, files()).catch(() => undefined);
    indexes.set(cwd, p);
    void p.then((r) => ready.set(cwd, r));
  }
  return p;
}

/**
 * The tree-sitter map when ready, otherwise the regex map, without the files `hidden` names (those a deny rule
 * covers). The map goes in code mode's <project_files> block (projectFilesBlock in src/modes).
 */
export function repoMapText(cwd: string, files: string[], hidden?: (file: string) => boolean): string {
  const idx = ready.get(cwd);
  if (!hidden) return idx?.map ?? regexCodeMap(cwd, files);
  if (!idx)
    return regexCodeMap(
      cwd,
      files.filter((f) => !hidden(f)),
    );
  return renderMap(
    idx.ranked.filter((r) => !hidden(r.file)),
    idx.budget,
  );
}
