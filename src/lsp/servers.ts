import { extname, relative } from 'node:path';
import { findServer, projectServerBinaries, SERVERS } from '../lspfind';
import { isProjectTrusted, isServerTrusted } from '../settings';

/**
 * Which language server handles a file: the registry in lspfind.ts, the user's [lsp] overrides and the project trust
 * that decides whether a project's own binary may run. Kept out of lspfind.ts because it reads settings.ts, which
 * imports lspfind.ts.
 */

/** The LSP languageId for each file extension quail opens documents for. */
const LANGUAGE_ID: Record<string, string> = {
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'typescriptreact',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'javascriptreact',
  py: 'python',
  pyi: 'python',
  go: 'go',
  rs: 'rust',
  cs: 'csharp',
  csx: 'csharp',
  c: 'c',
  h: 'c',
  cc: 'cpp',
  cpp: 'cpp',
  hpp: 'cpp',
  cxx: 'cpp',
  hh: 'cpp',
  m: 'objective-c',
  mm: 'objective-cpp',
  java: 'java',
  rb: 'ruby',
  php: 'php',
  lua: 'lua',
  zig: 'zig',
};

/** The languageId to open a file with `ext` (no dot, lower case) as; the extension itself when quail knows none. */
export const languageId = (ext: string) => LANGUAGE_ID[ext] ?? ext;

/** A server chosen for a file: its registry id (or the extension, for an override) and the command line to run. */
export interface ResolvedServer {
  id: string;
  command: string[];
}

/** Which server handles `file`. `overrides` maps an extension or server id to a command line ("off" disables). */
export function serverFor(
  file: string,
  cwd: string,
  overrides: Record<string, string> = {},
): ResolvedServer | undefined {
  const ext = extname(file).slice(1).toLowerCase();
  const spec = SERVERS.find((s) => s.exts.includes(ext));
  const override = overrides[ext] ?? (spec ? overrides[spec.id] : undefined);
  if (override !== undefined) {
    if (!override.trim() || override === 'off') return undefined;
    return { id: spec?.id ?? ext, command: override.trim().split(/\s+/) };
  }
  if (!spec) return undefined;
  const command = findServer(spec, cwd, (bin) => isServerTrusted(cwd, bin));
  return command && { id: spec.id, command };
}

/**
 * Why no server handles `file`, and what to do. With `cwd`, names the project's own server when that is what waits:
 * for a first /trust, or for /trust again because the binary is new or changed since.
 */
export function installHint(file: string, cwd?: string): string {
  const ext = extname(file).slice(1).toLowerCase();
  const spec = SERVERS.find((s) => s.exts.includes(ext));
  if (!spec) return `no language server is known for .${ext} files`;
  const hint = `no ${spec.id} language server found (install one of: ${spec.candidates.map((c) => c[0]).join(', ')}, or set [lsp] ${ext} = "<command>")`;
  const own = cwd ? projectServerBinaries(spec, cwd)[0] : undefined;
  if (!cwd || !own) return hint;
  const where = relative(cwd, own) || own;
  return isProjectTrusted(cwd)
    ? `${hint}. This project's own ${where} is new or changed since you trusted the project, so quail won't start it until you trust it again (/trust, or \`quail trust\` in a shell)`
    : `${hint}. This project has its own ${where}, which quail starts once you trust the project (/trust, or \`quail trust\` in a shell)`;
}
