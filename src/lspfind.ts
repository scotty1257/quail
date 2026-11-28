import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { delimiter, isAbsolute, join, relative, resolve } from 'node:path';

/**
 * Finding language servers: which binary would serve a language, and which of those binaries come from the project
 * itself. Kept apart from the LSP client so settings.ts can list a project's own servers for /trust without importing
 * the client (which imports settings.ts).
 */

export interface ServerSpec {
  id: string;
  exts: string[];
  /** Candidate command lines, first one found wins. */
  candidates: string[][];
}

export const SERVERS: ServerSpec[] = [
  {
    id: 'typescript',
    exts: ['ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs'],
    candidates: [
      ['typescript-language-server', '--stdio'],
      ['vtsls', '--stdio'],
    ],
  },
  {
    id: 'python',
    exts: ['py', 'pyi'],
    candidates: [['basedpyright-langserver', '--stdio'], ['pyright-langserver', '--stdio'], ['pylsp']],
  },
  { id: 'go', exts: ['go'], candidates: [['gopls']] },
  { id: 'rust', exts: ['rs'], candidates: [['rust-analyzer']] },
  {
    id: 'csharp',
    exts: ['cs', 'csx'],
    candidates: [['csharp-ls'], ['roslyn-language-server', '--stdio'], ['OmniSharp', '-lsp'], ['omnisharp', '-lsp']],
  },
  { id: 'cpp', exts: ['c', 'h', 'cc', 'cpp', 'hpp', 'cxx', 'hh', 'm', 'mm'], candidates: [['clangd']] },
  { id: 'java', exts: ['java'], candidates: [['jdtls']] },
  { id: 'ruby', exts: ['rb'], candidates: [['ruby-lsp'], ['solargraph', 'stdio']] },
  {
    id: 'php',
    exts: ['php'],
    candidates: [
      ['intelephense', '--stdio'],
      ['phpactor', 'language-server'],
    ],
  },
  { id: 'lua', exts: ['lua'], candidates: [['lua-language-server']] },
  { id: 'zig', exts: ['zig'], candidates: [['zls']] },
];

/** `p` with symlinks followed, or as an absolute path when it doesn't exist. */
export function realPath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

const roots = new Map<string, string[]>();

/** The directories that count as the project for `cwd`: cwd and its git checkout's top level, real paths. */
function projectRoots(cwd: string): string[] {
  let r = roots.get(cwd);
  if (r) return r;
  r = [realPath(cwd), resolve(cwd)];
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    }).trim();
    if (top) r.push(realPath(top));
  } catch {}
  roots.set(cwd, r);
  return r;
}

const under = (child: string, root: string) => {
  const rel = relative(root, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};

/** Whether `p`, as written or after following symlinks, is inside the project. */
function insideProject(p: string, cwd: string): boolean {
  const candidates = [resolve(cwd, p), realPath(resolve(cwd, p))];
  return candidates.some((c) => projectRoots(cwd).some((root) => under(c, root)));
}

/** TypeScript 7 (the native port) ships its own language server: `tsc --lsp --stdio`. */
function nativeTsServer(cwd: string): string[] | undefined {
  try {
    const pkg = JSON.parse(readFileSync(join(cwd, 'node_modules', 'typescript', 'package.json'), 'utf8')) as {
      version: string;
    };
    const tsc = join(cwd, 'node_modules', '.bin', 'tsc');
    if (Number(pkg.version.split('.')[0]) >= 7 && existsSync(tsc)) return [tsc, '--lsp', '--stdio'];
  } catch {}
  return undefined;
}

/**
 * The binaries named `bin` that exist, in the order they are tried: node_modules/.bin, then each PATH entry. `project`
 * says whether one comes from the project: node_modules/.bin, a relative PATH entry, or a PATH entry that lands inside
 * the project or its git checkout, symlinks followed.
 */
function found(bin: string, cwd: string): { path: string; project: boolean }[] {
  const out: { path: string; project: boolean }[] = [];
  const local = join(cwd, 'node_modules', '.bin', bin);
  if (existsSync(local)) out.push({ path: local, project: true });
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    const path = resolve(cwd, dir, bin);
    if (existsSync(path)) out.push({ path, project: !isAbsolute(dir) || insideProject(path, cwd) });
  }
  return out;
}

/**
 * The command line that serves `spec` in `cwd`. A binary from the project runs only when `allowProject` says so
 * (the user trusted it); a system or PATH binary outside the project always may.
 */
export function findServer(
  spec: ServerSpec,
  cwd: string,
  allowProject: (bin: string) => boolean,
): string[] | undefined {
  if (spec.id === 'typescript') {
    const native = nativeTsServer(cwd);
    if (native && allowProject(native[0])) return native;
  }
  for (const c of spec.candidates) {
    const bin = found(c[0], cwd).find((p) => !p.project || allowProject(p.path));
    if (bin) return [bin.path, ...c.slice(1)];
  }
  return undefined;
}

/** The binaries from the project that could serve `spec`, whether or not they may run. */
export function projectServerBinaries(spec: ServerSpec, cwd: string): string[] {
  const native = spec.id === 'typescript' ? nativeTsServer(cwd) : undefined;
  const own = spec.candidates.flatMap((c) =>
    found(c[0], cwd)
      .filter((p) => p.project)
      .map((p) => p.path),
  );
  return [...new Set([...(native ? [native[0]] : []), ...own])];
}

/** Every language server binary the project ships, for /trust to record and for the startup notice. */
export function allProjectServerBinaries(cwd: string): string[] {
  return [...new Set(SERVERS.flatMap((s) => projectServerBinaries(s, cwd)))];
}
