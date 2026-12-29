import { stat } from 'node:fs/promises';
import { z } from 'zod';
import { apiIndex } from '../apidocs';
import { formatEntry } from '../apidocs/apiindex';
import { lookUp } from '../apidocs/lookup';
import { docsLeftOut } from '../apidocs/sources';
import { FILE_TEXT } from '../autonomy/label';
import { buildProblemsCard, type MatchHit } from '../interaction/card';
import { lspFor } from '../lsp';
import type { LspClient } from '../lsp/client';
import { diagnosticCode, formatDiagnostics, listedDiagnostics, severityName, uriToRel } from '../lsp/diagnostics';
import type { Diagnostic, Location, Position } from '../lsp/protocol';
import { realTarget, resolvePath } from '../pathutil';
import { projectFiles } from '../repo/project';
import { prepareRepoIndex, tagFile } from '../repo/repomap';
import { countOf } from '../util/count';
import { readPlainFile, specialFileNote, specialKind } from '../util/plainfile';
import { withoutBrackets } from '../util/symbol';
import { rejectOnStop } from '../util/within';
import { blockedFiles, type FoundMatch, matchesCard, rel, secretPathReason } from './fs';
import { notFoundHint } from './nearfiles';
import { defineTool, givenNumber, type ToolContext, type ToolResult, traitsFor, truncate } from './registry';
import { secretsIn } from './sensitive';

/** A file's text, or undefined when it can't be read. */
async function readText(abs: string): Promise<string | undefined> {
  try {
    return (await readPlainFile(abs)).toString('utf8');
  } catch {
    return undefined;
  }
}

const readLines = async (abs: string): Promise<string[] | undefined> => (await readText(abs))?.split('\n');

/** Go's method receiver in front of the name: `(*Server).Handle`, `func (s *Server) Handle`. */
const RECEIVER = /^(?:func\s+)?\(\s*(?:\w+\s+)?\*?([\w.]+)(?:\[[^\]]*\])?\s*\)/;

/**
 * What follows the name in a declaration: `class Box extends Shape`, `class Box < Shape`, `class Box where T : Shape`,
 * `type Alias = Box`, `makeBox: string`.
 */
const AFTER_NAME = /(?:\s+(?:extends|implements|where\s+\w+\s*:)(?!\w)|\s*(?:[={,;|<]|:\s)).*$/s;

/** A type declared as Go does it, with its kind after the name: `type Server struct`, `type Port int`. */
const TYPE_NAME = /^(type\s+[\p{L}\p{N}_$]+)\s.*$/su;

/** Names in `text`; a shell function's can hold hyphens (`my-func`). */
const namesIn = (text: string) => text.match(/[\p{L}\p{N}_$]+(?:-[\p{L}\p{N}_$]+)*/gu) ?? [];

/**
 * The member a symbol names and the class it is qualified by: `Parser.parse`, `Parser::parse`, `Parser#parse()`. Models
 * copy a symbol from the code around it, so receivers, arguments, type arguments, operators and the rest of a
 * declaration are read past. No name for a symbol that holds none (`+`).
 */
export function splitSymbol(symbol: string): { name?: string; container?: string } {
  const bare = bareSymbol(symbol);
  const names = namesIn(bare).length ? namesIn(bare) : namesIn(symbol); // `<Box>` is a name in brackets
  return { name: names.at(-1), container: names.at(-2) };
}

/** The arguments of a call whose result a member is read from: `new Session().run`, `open(a, (b))?.close`. */
const CALLED_FOR_MEMBER = /\((?:[^()]|\([^()]*\))*\)(?=(?:\??\.|::)[\p{L}_$])/gu;

/** `symbol` without a receiver's brackets and the arguments of its calls: `Parser.parse` for `Parser(a).parse(b)`. */
const uncalled = (symbol: string) =>
  symbol.trim().replace(RECEIVER, '$1.').replace(CALLED_FOR_MEMBER, '').replace(/\(.*$/s, '');

/** `symbol` up to its name: `Server.Handle` for `func (s *Server) Handle(n int) int`. */
function bareSymbol(symbol: string): string {
  return withoutBrackets(uncalled(symbol)).replace(AFTER_NAME, '').replace(TYPE_NAME, '$1');
}

/** Finds `name` (from splitSymbol) as a whole word. */
const wholeWord = (name: string) =>
  new RegExp(`(?<![\\p{L}\\p{N}_$])${name.replaceAll('$', '\\$')}(?![\\p{L}\\p{N}_$])`, 'u');

/** Find where `symbol` appears in a file (near `line` when given). Small models are bad at columns, so we work them out. */
export function locate(lines: string[], symbol: string, sentLine?: number): Position | undefined {
  const line = givenNumber(sentLine);
  const { name, container } = splitSymbol(symbol);
  if (!name) return undefined;
  const re = wholeWord(name);
  const order: number[] = [];
  if (line) for (const d of [0, -1, 1, -2, 2, -3, 3]) order.push(line - 1 + d);
  for (let i = 0; i < lines.length; i++) order.push(i);
  // Prefer a line that also contains the qualifier (Type.member) when one was given.
  if (container && !line) {
    const type = wholeWord(container);
    const q = lines.findIndex((l) => re.test(l) && type.test(l));
    if (q >= 0) order.unshift(q);
  }
  for (const i of order) {
    const l = lines[i];
    if (l === undefined) continue;
    const m = re.exec(l);
    if (m) return { line: i, character: m.index };
  }
  return undefined;
}

/**
 * The symbol's place on a line, when the server's range covers exactly its name. A range into a line that has changed
 * since the server read it, or that covers an alias, gets no highlight rather than a wrong one.
 */
function symbolSpans(line: string, range: Location['range'], name: string): [number, number][] | undefined {
  const { start, end } = range;
  if (start.line !== end.line || line.slice(start.character, end.character) !== name) return undefined;
  return [[start.character, end.character]];
}

/** A location as the model reads it (`context` lines from it, or the one) and as the card shows it. */
async function snippet(
  cwd: string,
  loc: Location,
  name: string,
  context = 0,
): Promise<{ text: string; found: FoundMatch }> {
  const path = uriToRel(loc.uri, cwd);
  const lines = await readLines(resolvePath(cwd, path));
  const at = loc.range.start.line;
  const line = lines?.[at] ?? '';
  const hit: MatchHit = { line: at + 1, text: line, spans: symbolSpans(line, loc.range, name) };
  const shown = (text: string) => ({ text, found: { path, hit } });
  if (!lines) return shown(`${path}:${at + 1}`);
  if (!context) return shown(`${path}:${at + 1}: ${line.trim().slice(0, 200)}`);
  const end = Math.min(lines.length, at + context);
  return shown(
    `${path}:${at + 1}\n${lines
      .slice(at, end)
      .map((l, i) => `${String(at + i + 1).padStart(5)}  ${l}`)
      .join('\n')}`,
  );
}

type Blocked = ReturnType<typeof blockedFiles>;

/** The language server's locations minus those in files deny or ask rules cover (counted in `blocked`'s note). */
export function visibleLocations(locs: Location[], cwd: string, blocked: Blocked): Location[] {
  return locs.filter((l) => !blocked.test(resolvePath(cwd, uriToRel(l.uri, cwd))));
}

/**
 * The file (relative to the project) a hover's text comes from, when deny or ask rules cover it. Hover text is the
 * definition's signature and doc comment, so it can quote a file the rules hide (`const API_KEY = 'sk-…'`): the
 * definition is asked for at the same position and its files are checked. A server that can't answer the definition
 * request leaves nothing to check, so the hover shows as before.
 */
async function hoverTargetCovered(
  client: LspClient,
  params: { textDocument: { uri: string }; position: Position },
  cwd: string,
  blocked: Blocked,
): Promise<string | undefined> {
  const targets = toLocations(await client.request('textDocument/definition', params).catch(() => undefined));
  const hit = targets.find((l) => blocked.test(resolvePath(cwd, uriToRel(l.uri, cwd))));
  return hit && uriToRel(hit.uri, cwd);
}

function toLocations(r: unknown): Location[] {
  if (!r) return [];
  const arr = Array.isArray(r) ? r : [r];
  return arr
    .map(
      (x: {
        uri?: string;
        range?: Location['range'];
        targetUri?: string;
        targetSelectionRange?: Location['range'];
        targetRange?: Location['range'];
      }) =>
        x.targetUri
          ? { uri: x.targetUri, range: (x.targetSelectionRange ?? x.targetRange)! }
          : { uri: x.uri!, range: x.range! },
    )
    .filter((l) => l.uri && l.range);
}

function hoverText(r: unknown): string {
  const c = (r as { contents?: unknown })?.contents;
  const one = (x: unknown): string => (typeof x === 'string' ? x : ((x as { value?: string })?.value ?? ''));
  return (Array.isArray(c) ? c.map(one).join('\n\n') : one(c)).trim();
}

/** Servers that have given a non-empty answer, so an empty one from them means nothing was found. */
const answered = new WeakSet<LspClient>();

/**
 * Language servers answer empty while they are still indexing, so an empty answer is retried once, and only until the
 * server has given a non-empty answer: after that, empty means no references or definition. Retrying every empty
 * answer four times made an honest "No references found" take 6 s.
 */
export async function withWarmup<T>(client: LspClient, fn: () => Promise<T>, empty: (t: T) => boolean): Promise<T> {
  const r = await fn();
  if (!empty(r)) {
    answered.add(client);
    return r;
  }
  if (answered.has(client) || Date.now() - client.started >= 30000) return r;
  await new Promise((res) => setTimeout(res, 1500));
  return fn();
}

/**
 * The definitions that sit in `container` when there are any, otherwise all of them. `Parser.parse` means the method
 * in `Parser`; for `parser.parse`, where it is most often a variable's name, the ones in `Parser` come first.
 */
export function inContainer<T extends { container?: string }>(defs: T[], container?: string): T[] {
  if (!container) return defs;
  const own = defs.filter((d) => d.container === container);
  if (own.length) return own;
  const isAlike = (d: T) => d.container?.toLowerCase() === container.toLowerCase();
  return [...defs.filter(isAlike), ...defs.filter((d) => !isAlike(d))];
}

/** What says which type a definition sits in. */
type InType = { container?: string };

/** What the project defines under a name: a type (or a module), which has members, or functions only. */
async function symbolKind(ctx: ToolContext, name: string): Promise<'type' | 'function' | undefined> {
  const defs = (await prepareRepoIndex(ctx.cwd))?.defs.get(name);
  return defs && (defs.every((d) => d.isFunction) ? 'function' : 'type');
}

/**
 * The first line of an answer that is about another type's member than the one asked for, naming that type: `Lid.open`
 * where Lid inherits it from Box, or where nothing but the name fits (#489). For a word that names no type of the
 * project, such as the variable in `session.run` or the function in `connect().close`, it says that quail can't tell
 * (#508). Empty when a definition has no
 * type quail knows of (a function, a Rust or C++ method written outside its type), and for `class Box`, whose word
 * before the name is not a type. `others` are the definitions the answer leaves out: the one Lid inherits may be among
 * them.
 */
async function elsewhereNote(ctx: ToolContext, symbol: string, defs: InType[], others: InType[] = []): Promise<string> {
  const { name, container } = splitSymbol(symbol);
  const types = [...new Set(defs.map((d) => d.container))];
  if (!container || !/[.#]|::|->/.test(bareSymbol(symbol))) return '';
  if (!types.length || types.some((t) => t === undefined || t === container)) return '';
  const list = (of: (string | undefined)[]) => of.map((t) => `${t}.${name}`).join(', ');
  const rest = [...new Set(others.map((d) => d.container))].filter((t) => t && !types.includes(t)).slice(0, 5);
  const also = rest.length ? ` Also in the project: ${list(rest)}.` : '';
  const kind = await symbolKind(ctx, container);
  const unknown = `code_nav can't tell what ${container} ${kind === 'function' ? 'returns' : 'is'}.`;
  const why = kind === 'type' ? `No ${name} was found in ${container} itself.` : unknown;
  return `[${why} ${types.length > 1 ? 'These are' : 'This is'} ${list(types)}.${also}]\n`;
}

/**
 * elsewhereNote for where a language server says that a use of `symbol` is defined. Only for a type of the project:
 * in `srv.Handle` the word before the name is most often a variable, in `connect().close` it is a function, and the
 * server knows what type either gives.
 */
async function inheritedNote(ctx: ToolContext, symbol: string, locs: Location[]): Promise<string> {
  const { name = '', container = '' } = splitSymbol(symbol);
  if ((await symbolKind(ctx, container)) !== 'type') return '';
  const defs = (await prepareRepoIndex(ctx.cwd))?.defs;
  if (!defs) return '';
  const files = locs.map((l) => uriToRel(l.uri, ctx.cwd));
  const near = (defs.get(name) ?? []).filter((d) => files.includes(d.file));
  const exact = near.filter((d) => locs.some((l, i) => files[i] === d.file && l.range.start.line + 1 === d.line));
  if (exact.length) return elsewhereNote(ctx, symbol, exact);
  // An overload's signature is not in the repo map, so its file decides when only one type there has the name.
  return new Set(near.map((d) => d.container)).size === 1 ? elsewhereNote(ctx, symbol, near) : '';
}

/**
 * Where the repo map defines `symbol`, without files the rules cover. Its last part is looked up as written first:
 * `empty?` and `name=` in Ruby and `operator==` in C++ are whole names. splitSymbol's name comes after that.
 */
async function definitionsOf(ctx: ToolContext, symbol: string, blocked: Blocked) {
  const defs = (await prepareRepoIndex(ctx.cwd))?.defs;
  if (!defs) return [];
  const parts = uncalled(symbol).trim().split(/[.:#]/).filter(Boolean);
  const asWritten = defs.get(parts.at(-1) ?? '');
  const { name = '', container } = splitSymbol(symbol);
  const found = asWritten ?? defs.get(name) ?? [];
  return inContainer(
    found.filter((h) => !blocked.test(resolvePath(ctx.cwd, h.file))),
    asWritten ? splitSymbol(parts.slice(0, -1).join('.')).name : container,
  );
}

/** How many definitions and text matches code_nav lists without a language server. */
const DEFINITIONS_SHOWN = 10;
const MATCHES_SHOWN = 60;

async function fallbackDefinition(ctx: ToolContext, symbol: string, blocked: Blocked) {
  const hits = await definitionsOf(ctx, symbol, blocked);
  if (!hits.length) return undefined;
  const shown = hits.slice(0, DEFINITIONS_SHOWN);
  const list = shown.map((h) => `${h.file}:${h.line}: ${h.signature}`).join('\n');
  const more = hits.length > shown.length ? `\n(Showing the first ${shown.length} of ${hits.length} definitions.)` : '';
  return {
    text: (await elsewhereNote(ctx, symbol, shown)) + list + more,
    card: matchesCard(
      symbol,
      shown.map((h) => ({ path: h.file, hit: { line: h.line, text: h.signature } })),
      { total: hits.length },
    ),
  };
}

async function grepReferences(ctx: ToolContext, symbol: string, blocked: Blocked) {
  const { name } = splitSymbol(symbol);
  if (!name) return { text: '' };
  const re = wholeWord(name);
  const every = new RegExp(re.source, 'gu');
  const out: string[] = [];
  // Every line is counted; the first are shown.
  let count = 0;
  const found: FoundMatch[] = [];
  let skipped = false;
  const isSecret = secretsIn(ctx.cwd, ctx.cwd);
  let secret = 0;
  for (const f of projectFiles(ctx.cwd)) {
    const abs = resolvePath(ctx.cwd, f);
    const lines = await readLines(abs);
    if (!lines) continue;
    if (lines.length > 20000) {
      skipped ||= !blocked.covers(abs);
      continue;
    }
    // Checked only for files that match, so the notes count files that had something to show.
    if (!lines.some((l) => re.test(l)) || blocked.test(abs)) continue;
    const real = realTarget(abs);
    if (!real || isSecret(real)) {
      secret++;
      continue;
    }
    lines.forEach((l, i) => {
      if (!re.test(l) || ++count > MATCHES_SHOWN) return;
      out.push(`${f}:${i + 1}: ${l.trim().slice(0, 200)}`);
      const spans = [...l.matchAll(every)].map((m): [number, number] => [m.index, m.index + m[0].length]);
      found.push({ path: f, hit: { line: i + 1, text: l, spans } });
    });
  }
  if (count > out.length)
    out.push(
      `(Showing the first ${out.length} of ${count} lines with ${name}. Use grep with a path or glob for the rest.)`,
    );
  if (secret)
    out.push(
      `(${countOf(secret, 'file')} left out: in a place that holds secrets. Use read_file with a file's path to ask for it.)`,
    );
  return { text: out.join('\n'), card: matchesCard(symbol, found, { total: count, partial: skipped || secret > 0 }) };
}

/** The most errors and warnings diagnostics lists. */
const LISTED_PROBLEMS = 40;

/** The card for the errors and warnings the text lists, or none for a clean file. */
function problemsCard(file: string, diags: Diagnostic[]) {
  const listed = listedDiagnostics(diags, 2);
  if (!listed.length) return undefined;
  return buildProblemsCard({
    items: listed.slice(0, LISTED_PROBLEMS).map((d) => ({
      file,
      line: d.range.start.line + 1,
      column: d.range.start.character + 1,
      severity: severityName(d) === 'warning' ? ('warning' as const) : ('error' as const),
      message: d.message,
      code: diagnosticCode(d),
    })),
    more: Math.max(0, listed.length - LISTED_PROBLEMS),
  });
}

/** What code_nav answers for a path it can't use, at once and with what to do instead; undefined for a file. */
async function pathProblem(path: string, ctx: ToolContext): Promise<ToolResult | undefined> {
  const info = await stat(resolvePath(ctx.cwd, path)).catch(() => undefined);
  if (!info)
    return { output: `File not found: ${path}.${notFoundHint(path, ctx)}`, isError: true, summary: 'not found' };
  if (info.isDirectory())
    return {
      output: `${path} is a directory, and code_nav needs a file. Use list_dir to see the files in it.`,
      isError: true,
      summary: 'is a directory',
    };
  const special = specialKind(info);
  return special ? { output: specialFileNote(path, special), isError: true, summary: 'not a regular file' } : undefined;
}

const codeNav = defineTool({
  name: 'code_nav',
  description:
    "Exact code navigation through the language server: where a symbol is defined, every place it is used, its type/signature (hover), compiler diagnostics for a file, or a file's outline. More precise than grep. Give the symbol name and the file where you saw it (and the line if you know it).",
  schema: z.object({
    action: z.enum(['definition', 'references', 'hover', 'implementations', 'diagnostics', 'outline']),
    symbol: z
      .string()
      .optional()
      .describe('Identifier, e.g. "parseArgs" or "Session.run" (not needed for diagnostics/outline)'),
    path: z.string().optional().describe('File where the symbol appears (required for diagnostics/outline)'),
    line: z.number().int().optional().describe('1-based line where the symbol appears, if known'),
  }),
  risk: 'safe',
  traits: traitsFor({ showsPath: 'read', pathIs: 'file-or-project', underReadRules: true, listsMatches: true }),
  brings: () => FILE_TEXT,
  label: (a) => `${a.action} ${a.symbol ?? ''}${a.path ? ` in ${rel(a.path)}` : ''}`.trim(),
  // outline and the symbol lookups read the file itself, so a secret one asks as read_file does.
  alwaysAsk: (a, ctx) => (a.path ? secretPathReason(resolvePath(ctx.cwd, a.path), ctx.cwd) : undefined),
  async run(a, ctx) {
    const overrides = ctx.config.lsp;
    const limits = { isOffline: !!ctx.offline, isSandboxed: ctx.config.sandbox };
    // Asked about a file that isn't there, a language server says nothing until the wait for it runs out.
    const problem = a.path ? await pathProblem(a.path, ctx) : undefined;
    if (problem) return problem;

    if (a.action === 'outline') {
      if (!a.path) return { output: 'outline needs a path.', isError: true };
      const abs = resolvePath(ctx.cwd, a.path);
      const text = await readText(abs);
      if (text === undefined) return { output: `Couldn't read ${a.path}.`, isError: true };
      const tags = await tagFile(abs, text);
      if (!tags?.defs.length) return { output: `No definitions found in ${a.path}.` };
      return {
        output: tags.defs.map((d) => `${'  '.repeat(d.depth)}${d.line}: ${d.signature}`).join('\n'),
        summary: countOf(tags.defs.length, 'symbol'),
      };
    }

    if (a.action === 'diagnostics') {
      if (!a.path) return { output: 'diagnostics needs a path.', isError: true };
      const abs = resolvePath(ctx.cwd, a.path);
      try {
        const client = await lspFor(ctx.cwd, abs, overrides, limits);
        const d = await client.diagnostics(abs, 15000);
        if (!d) {
          return {
            output: `The language server hasn't reported on ${a.path} yet. Try again in a moment.`,
            summary: 'not checked',
          };
        }
        const text = formatDiagnostics(rel(a.path), d, 2, LISTED_PROBLEMS);
        const errors = d.filter((x) => (x.severity ?? 1) === 1).length;
        return {
          output: text || `No errors or warnings in ${a.path}.`,
          summary: errors ? `${errors} error${errors === 1 ? '' : 's'}` : 'clean',
          card: problemsCard(rel(a.path), d),
        };
      } catch (e) {
        return {
          output: `${(e as Error).message}. Run the project's build/type-check with run_command instead.`,
          isError: true,
          summary: 'no language server',
        };
      }
    }

    if (!a.symbol) return { output: `${a.action} needs a symbol.`, isError: true };
    if (!splitSymbol(a.symbol).name)
      return {
        output: `"${a.symbol}" is not a name code_nav can look up. Give one like parseArgs or Session.run.`,
        isError: true,
      };

    // Find a file and position for the symbol.
    let path = a.path;
    let line = a.line;
    let note = ''; // says so when what was found is another type's
    const blocked = blockedFiles(ctx, 'code_nav');
    if (!path) {
      const hits = await definitionsOf(ctx, a.symbol, blocked);
      const [hit] = hits;
      if (!hit)
        return {
          output: `Couldn't find where ${a.symbol} is defined. Pass the path of a file that uses it.${blocked.note()}`,
          isError: true,
        };
      path = hit.file;
      line = hit.line;
      note = await elsewhereNote(ctx, a.symbol, [hit], hits);
    }
    const abs = resolvePath(ctx.cwd, path);
    const lines = await readLines(abs);
    if (!lines) return { output: `Couldn't read ${path}.`, isError: true };
    const pos = locate(lines, a.symbol, line);
    if (!pos)
      return { output: `"${a.symbol}" doesn't appear in ${path}${line ? ` near line ${line}` : ''}.`, isError: true };

    let client: LspClient;
    try {
      client = await lspFor(ctx.cwd, abs, overrides, limits);
    } catch (e) {
      // No language server: answer from the repo map / text search, and say so.
      const approximate = `[no language server: ${(e as Error).message}; showing approximate results]`;
      if (a.action === 'references') {
        const r = await grepReferences(ctx, a.symbol, blocked);
        const output = `${approximate}\n${note}${r.text || 'No matches.'}${blocked.note()}`;
        return { output, summary: 'text matches', card: r.card };
      }
      const d = await fallbackDefinition(ctx, a.symbol, blocked);
      return {
        output: `${approximate}\n${d?.text ?? 'Not found in the repo map.'}${blocked.note()}`,
        summary: d ? 'repo map' : 'not found',
        isError: !d,
        card: d?.card,
      };
    }

    const uri = client.sync(abs);
    const params = { textDocument: { uri }, position: pos };
    try {
      if (a.action === 'hover') {
        const r = await withWarmup(
          client,
          () => client.request('textDocument/hover', params),
          (x) => !hoverText(x),
        );
        const text = hoverText(r);
        const covered = text ? await hoverTargetCovered(client, params, ctx.cwd, blocked) : undefined;
        if (covered)
          return { output: `left out: the user's deny or ask permission rules cover ${covered}`, summary: 'left out' };
        return {
          output: note + (text ? truncate(text, 4000) : `No type information for ${a.symbol}.`),
          summary: text
            ? text
                .split('\n')
                .find((l) => l.trim() && !l.startsWith('```'))
                ?.slice(0, 80)
            : 'nothing',
        };
      }
      const method = {
        definition: 'textDocument/definition',
        references: 'textDocument/references',
        implementations: 'textDocument/implementation',
      }[a.action];
      const req = a.action === 'references' ? { ...params, context: { includeDeclaration: false } } : params;
      const found = toLocations(
        await withWarmup(
          client,
          () => client.request(method, req),
          (x) => !toLocations(x).length,
        ),
      );
      const locs = visibleLocations(found, ctx.cwd, blocked);
      if (!locs.length)
        return { output: `${note}No ${a.action} found for ${a.symbol}.${blocked.note()}`, summary: 'none' };
      if (a.path && a.action === 'definition') note = await inheritedNote(ctx, a.symbol, locs);
      const { name = '' } = splitSymbol(a.symbol);
      const shown = await Promise.all(
        locs.slice(0, 60).map((l) => snippet(ctx.cwd, l, name, a.action === 'definition' ? 8 : 0)),
      );
      const more = locs.length > 60 ? `\n… ${locs.length - 60} more` : '';
      return {
        output: note + shown.map((s) => s.text).join(a.action === 'definition' ? '\n\n' : '\n') + more + blocked.note(),
        summary: `${locs.length} location${locs.length === 1 ? '' : 's'}`,
        card: matchesCard(
          a.symbol,
          shown.map((s) => s.found),
          { total: locs.length },
        ),
      };
    } catch (e) {
      return { output: `Language server error: ${(e as Error).message}`, isError: true };
    }
  },
});

/**
 * code_nav, with every wait in it (the language server's start, its answers, the repo map) ended by Stop. It only reads,
 * so the work is left to finish unseen: a server that was starting is then there for the next message.
 */
export const codeNavTool: typeof codeNav = {
  ...codeNav,
  run: async (a, ctx) => rejectOnStop(ctx.signal, codeNav.run(a, ctx)),
};

/** For a lookup that found nothing: the docs quail didn't read, so the model doesn't take an API in them for unknown. */
function unreadDocsNote(ctx: ToolContext): string {
  const why = docsLeftOut(ctx.config, ctx.cwd, ctx.conversation);
  return why ? `\n\n${why} What you asked for may still exist.` : '';
}

export const apiDocsTool = defineTool({
  name: 'api_docs',
  description:
    'Look up exact signatures and documentation for the project\'s library APIs (e.g. SolidWorks interop). Use it before calling any library method you are not certain about — never guess a signature. Query with "Type.Member", a member name, a type name (lists its members), or keywords.',
  schema: z.object({
    query: z.string().describe('e.g. "IModelDoc2.SaveAs3", "SaveAs3", "IFeatureManager", or "insert sketch fillet"'),
    limit: z.number().int().optional().describe('Max results (default 5)'),
  }),
  risk: 'safe',
  traits: traitsFor({}),
  brings: () => FILE_TEXT,
  label: (a) => a.query,
  async run(a, ctx) {
    const idx = apiIndex(ctx.config, ctx.cwd);
    if (!idx) {
      const none = 'No API docs were found ([apiDocs] paths, or files in .quail/apidocs/).';
      return { output: none + unreadDocsNote(ctx), isError: true };
    }
    const q = a.query.trim();
    const { type: name, note, entries } = lookUp(idx, q, Math.min(givenNumber(a.limit) ?? 5, 15));
    if (name) {
      const members = idx.members(name);
      const type = idx.exact(name).find((e) => e.kind === 'type');
      const list = members
        .slice(0, 120)
        .map((e) => `- ${e.signature}${e.summary ? ` — ${e.summary.split('\n')[0].slice(0, 100)}` : ''}`)
        .join('\n');
      return {
        output: `${type ? `${formatEntry(type)}\n\n` : ''}Members of ${name} (${members.length}):\n${list}${members.length > 120 ? `\n… ${members.length - 120} more — query a specific member` : ''}`,
        summary: countOf(members.length, 'member'),
      };
    }
    if (!note && !entries.length)
      return {
        output: `Nothing in the API docs matches "${q}". Try a type name or different keywords.${unreadDocsNote(ctx)}`,
        summary: 'no match',
      };
    const found = truncate([...(note ? [note] : []), ...entries.map((e) => formatEntry(e))].join('\n\n'), 10000);
    return {
      output: note ? found + unreadDocsNote(ctx) : found,
      summary: note ? 'no exact match' : countOf(entries.length, 'result'),
    };
  },
});
