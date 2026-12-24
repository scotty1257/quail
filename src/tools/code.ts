import { z } from 'zod';
import { apiIndex } from '../apidocs';
import { formatEntry } from '../apidocs/apiindex';
import { buildProblemsCard, type MatchHit } from '../interaction/card';
import { lspFor } from '../lsp';
import type { LspClient } from '../lsp/client';
import { diagnosticCode, formatDiagnostics, listedDiagnostics, severityName, uriToRel } from '../lsp/diagnostics';
import type { Diagnostic, Location, Position } from '../lsp/protocol';
import { resolvePath } from '../pathutil';
import { projectFiles } from '../repo/project';
import { prepareRepoIndex, tagFile } from '../repo/repomap';
import { countOf } from '../util/count';
import { readPlainFile, specialFileNote, specialKindAt } from '../util/plainfile';
import { blockedFiles, type FoundMatch, matchesCard, rel, secretPathReason } from './fs';
import { defineTool, givenNumber, type ToolContext, traitsFor, truncate } from './registry';

/** A file's text, or undefined when it can't be read. */
async function readText(abs: string): Promise<string | undefined> {
  try {
    return (await readPlainFile(abs)).toString('utf8');
  } catch {
    return undefined;
  }
}

const readLines = async (abs: string): Promise<string[] | undefined> => (await readText(abs))?.split('\n');

/** Find where `symbol` appears in a file (near `line` when given). Small models are bad at columns, so we work them out. */
export function locate(lines: string[], symbol: string, sentLine?: number): Position | undefined {
  const line = givenNumber(sentLine);
  const name = symbol.replace(/\(.*$/, '').split(/[.:#]/).filter(Boolean).pop() ?? symbol;
  const re = new RegExp(`(?<![\\w$])${name.replace(/[$]/g, '\\$')}(?![\\w$])`);
  const order: number[] = [];
  if (line) for (const d of [0, -1, 1, -2, 2, -3, 3]) order.push(line - 1 + d);
  for (let i = 0; i < lines.length; i++) order.push(i);
  // Prefer a line that also contains the qualifier (Type.member) when one was given.
  const qualifier = symbol.includes('.') ? symbol.split('.').slice(-2)[0] : undefined;
  if (qualifier && !line) {
    const q = lines.findIndex((l) => re.test(l) && l.includes(qualifier));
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

/** The member a symbol names and the class it is qualified by: `Parser.parse`, `Parser::parse`, `Parser#parse()`. */
export function splitSymbol(symbol: string): { name: string; container?: string } {
  const parts = symbol.replace(/\(.*$/, '').split(/[.:#]/).filter(Boolean);
  return { name: parts[parts.length - 1] ?? symbol, container: parts.length > 1 ? parts[parts.length - 2] : undefined };
}

/**
 * The definitions that sit in `container` when there are any, otherwise all of them. `Parser.parse` means the method
 * in `Parser`; a name no class of that name defines keeps the answer it always had.
 */
export function inContainer<T extends { container?: string }>(defs: T[], container?: string): T[] {
  const own = container ? defs.filter((d) => d.container === container) : [];
  return own.length ? own : defs;
}

/** The most definitions the repo map's answer shows, and the most lines its text search does. */
const MAP_DEFINITIONS = 10;
const TEXT_REFERENCES = 60;

async function fallbackDefinition(ctx: ToolContext, symbol: string, blocked: Blocked) {
  const idx = await prepareRepoIndex(ctx.cwd);
  const { name, container } = splitSymbol(symbol);
  const found = idx?.defs.get(name)?.filter((h) => !blocked.test(resolvePath(ctx.cwd, h.file)));
  if (!found?.length) return undefined;
  const hits = inContainer(found, container);
  const shown = hits.slice(0, MAP_DEFINITIONS);
  return {
    text: shown.map((h) => `${h.file}:${h.line}: ${h.signature}`).join('\n'),
    card: matchesCard(
      symbol,
      shown.map((h) => ({ path: h.file, hit: { line: h.line, text: h.signature } })),
      { total: hits.length },
    ),
  };
}

async function grepReferences(ctx: ToolContext, symbol: string, blocked: Blocked) {
  const name = symbol.replace(/\(.*$/, '').split(/[.:#]/).filter(Boolean).pop() ?? symbol;
  const re = new RegExp(`(?<![\\w$])${name.replace(/[$]/g, '\\$')}(?![\\w$])`);
  const every = new RegExp(re.source, 'g');
  const out: string[] = [];
  const found: FoundMatch[] = [];
  let skipped = false;
  for (const f of projectFiles(ctx.cwd)) {
    const lines = await readLines(resolvePath(ctx.cwd, f));
    if (!lines) continue;
    if (lines.length > 20000) {
      skipped ||= !blocked.covers(resolvePath(ctx.cwd, f));
      continue;
    }
    // Checked only for files that match, so the note counts files that had something to show.
    if (lines.some((l) => re.test(l)) && blocked.test(resolvePath(ctx.cwd, f))) continue;
    lines.forEach((l, i) => {
      if (out.length >= TEXT_REFERENCES || !re.test(l)) return;
      out.push(`${f}:${i + 1}: ${l.trim().slice(0, 200)}`);
      const spans = [...l.matchAll(every)].map((m): [number, number] => [m.index, m.index + m[0].length]);
      found.push({ path: f, hit: { line: i + 1, text: l, spans } });
    });
    if (out.length >= TEXT_REFERENCES) break;
  }
  // The search stops at the cap, so a full list cannot tell whether there was more; nor can one that skipped a file.
  const partial = skipped || out.length >= TEXT_REFERENCES;
  return { text: out.join('\n'), card: matchesCard(symbol, found, { partial }) };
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

export const codeNavTool = defineTool({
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
  label: (a) => `${a.action} ${a.symbol ?? ''}${a.path ? ` in ${rel(a.path)}` : ''}`.trim(),
  // outline and the symbol lookups read the file itself, so a secret one asks as read_file does.
  alwaysAsk: (a, ctx) => (a.path ? secretPathReason(resolvePath(ctx.cwd, a.path), ctx.cwd) : undefined),
  async run(a, ctx) {
    const overrides = ctx.config.lsp;
    const special = a.path && (await specialKindAt(resolvePath(ctx.cwd, a.path)));
    if (a.path && special)
      return { output: specialFileNote(a.path, special), isError: true, summary: 'not a regular file' };

    if (a.action === 'outline') {
      if (!a.path) return { output: 'outline needs a path.', isError: true };
      const abs = resolvePath(ctx.cwd, a.path);
      const text = await readText(abs);
      if (text === undefined) return { output: `File not found: ${a.path}`, isError: true };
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
        const client = await lspFor(ctx.cwd, abs, overrides);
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

    // Find a file and position for the symbol.
    let path = a.path;
    let line = a.line;
    const blocked = blockedFiles(ctx, 'code_nav');
    if (!path) {
      const idx = await prepareRepoIndex(ctx.cwd);
      const { name, container } = splitSymbol(a.symbol);
      const found = idx?.defs.get(name)?.filter((h) => !blocked.test(resolvePath(ctx.cwd, h.file))) ?? [];
      const hit = inContainer(found, container)[0];
      if (!hit)
        return {
          output: `Couldn't find where ${a.symbol} is defined. Pass the path of a file that uses it.${blocked.note()}`,
          isError: true,
        };
      path = hit.file;
      line = hit.line;
    }
    const abs = resolvePath(ctx.cwd, path);
    const lines = await readLines(abs);
    if (!lines) return { output: `File not found: ${path}`, isError: true };
    const pos = locate(lines, a.symbol, line);
    if (!pos)
      return { output: `"${a.symbol}" doesn't appear in ${path}${line ? ` near line ${line}` : ''}.`, isError: true };

    let client: LspClient;
    try {
      client = await lspFor(ctx.cwd, abs, overrides);
    } catch (e) {
      // No language server: answer from the repo map / text search, and say so.
      const note = `[no language server: ${(e as Error).message}; showing approximate results]`;
      if (a.action === 'references') {
        const r = await grepReferences(ctx, a.symbol, blocked);
        const output = `${note}\n${r.text || 'No matches.'}${blocked.note()}`;
        return { output, summary: 'text matches', card: r.card };
      }
      const d = await fallbackDefinition(ctx, a.symbol, blocked);
      return {
        output: `${note}\n${d?.text ?? 'Not found in the repo map.'}${blocked.note()}`,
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
          output: text ? truncate(text, 4000) : `No type information for ${a.symbol}.`,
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
      if (!locs.length) return { output: `No ${a.action} found for ${a.symbol}.${blocked.note()}`, summary: 'none' };
      const { name } = splitSymbol(a.symbol);
      const shown = await Promise.all(
        locs.slice(0, 60).map((l) => snippet(ctx.cwd, l, name, a.action === 'definition' ? 8 : 0)),
      );
      const more = locs.length > 60 ? `\n… ${locs.length - 60} more` : '';
      return {
        output: shown.map((s) => s.text).join(a.action === 'definition' ? '\n\n' : '\n') + more + blocked.note(),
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
  label: (a) => a.query,
  async run(a, ctx) {
    const idx = apiIndex(ctx.config, ctx.cwd);
    if (!idx)
      return { output: 'No API docs are configured ([apiDocs] paths, or files in .quail/apidocs/).', isError: true };
    const q = a.query.trim();
    if (idx.hasType(q) && !q.includes('.')) {
      const members = idx.members(q);
      const type = idx.exact(q).find((e) => e.kind === 'type');
      const list = members
        .slice(0, 120)
        .map((e) => `- ${e.signature}${e.summary ? ` — ${e.summary.split('\n')[0].slice(0, 100)}` : ''}`)
        .join('\n');
      return {
        output: `${type ? `${formatEntry(type)}\n\n` : ''}Members of ${q} (${members.length}):\n${list}${members.length > 120 ? `\n… ${members.length - 120} more — query a specific member` : ''}`,
        summary: countOf(members.length, 'member'),
      };
    }
    const hits = idx.search(q, Math.min(givenNumber(a.limit) ?? 5, 15));
    if (!hits.length)
      return {
        output: `Nothing in the API docs matches "${q}". Try a type name or different keywords.`,
        summary: 'no match',
      };
    return {
      output: truncate(hits.map((e) => formatEntry(e)).join('\n\n'), 10000),
      summary: `${hits.length} result${hits.length === 1 ? '' : 's'}`,
    };
  },
});
