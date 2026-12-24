import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { smallFileText } from '../util/smallfile';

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

/** The major version of the `typescript` package whose package.json is at `pkgJson`, or undefined when unreadable. */
function typescriptMajor(pkgJson: string): number | undefined {
  try {
    const pkg = JSON.parse(smallFileText(pkgJson) ?? '') as { version?: unknown };
    const major = Number(String(pkg.version).split('.')[0]);
    return Number.isFinite(major) ? major : undefined;
  } catch {
    return undefined;
  }
}

/** TypeScript 7 (the native port) ships its own language server: `tsc --lsp --stdio`. */
function nativeTsServer(cwd: string): string[] | undefined {
  const tsc = join(cwd, 'node_modules', '.bin', 'tsc');
  const major = typescriptMajor(join(cwd, 'node_modules', 'typescript', 'package.json'));
  return major !== undefined && major >= 7 && existsSync(tsc) ? [tsc, '--lsp', '--stdio'] : undefined;
}

/**
 * Whether the project has its own `typescript` package with a tsserver (before 7). typescript-language-server and vtsls load the workspace's
 * tsserver, so without one they fail `initialize` ("Could not find a valid TypeScript installation") and every edit
 * in a plain JS project went unchecked: in the eval, ornith-1.5:9b threw an un-imported `NotFoundError` in 10 runs
 * that a working server would have flagged.
 */
const projectHasTsserver = (cwd: string) => {
  // TypeScript 7 (the native port) ships no tsserver, so these servers fail on it as on no typescript at all.
  const major = typescriptMajor(join(cwd, 'node_modules', 'typescript', 'package.json'));
  return major !== undefined && major < 7;
};

/**
 * Where quail's own `typescript` package.json is, resolved when called and never cached, so the bundle in dist/
 * finds it in quail's install rather than at a path fixed at build time. Tests replace `packageJson`.
 */
export const quailTypeScript = {
  packageJson: (): string => createRequire(import.meta.url).resolve('typescript/package.json'),
};

/**
 * quail's own TypeScript 7 language server, run as `node <its bin/tsc> --lsp --stdio` (bin/tsc is a JS launcher).
 * It ships with quail rather than the project, so it needs no trust. Undefined when missing or older than 7.
 */
function quailTsServer(): string[] | undefined {
  let pkgJson: string;
  try {
    pkgJson = quailTypeScript.packageJson();
  } catch {
    return undefined;
  }
  const major = typescriptMajor(pkgJson);
  const tsc = join(dirname(pkgJson), 'bin', 'tsc');
  if (major === undefined || major < 7 || !existsSync(tsc)) return undefined;
  return [process.execPath, tsc, '--lsp', '--stdio'];
}

/** The part of the running process runtimeEnv reads; tests pass a fake to cover the desktop app without Electron. */
export interface Runtime {
  execPath: string;
  versions: { electron?: string };
}

/**
 * The variables a server's command line needs on top of the usual language-server environment. quailTsServer runs
 * TypeScript's server with `process.execPath`, which in the desktop app's engine (an Electron utility process) is the
 * app's own binary: without ELECTRON_RUN_AS_NODE=1 that binary starts as Electron, not Node, and the server dies at
 * once. Nothing under plain Node, or for a command that runs any other binary.
 */
export function runtimeEnv(command: string[], runtime: Runtime = process): Record<string, string> {
  return runtime.versions.electron && command[0] === runtime.execPath ? { ELECTRON_RUN_AS_NODE: '1' } : {};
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

/** The first of `spec`'s candidate binaries that may run in `cwd`, as a command line. */
function firstCandidate(spec: ServerSpec, cwd: string, allowProject: (bin: string) => boolean): string[] | undefined {
  for (const c of spec.candidates) {
    const bin = found(c[0], cwd).find((p) => !p.project || allowProject(p.path));
    if (bin) return [bin.path, ...c.slice(1)];
  }
  return undefined;
}

/**
 * The command line that serves `spec` in `cwd`. A binary from the project runs only when `allowProject` says so
 * (the user trusted it); a system or PATH binary outside the project always may.
 *
 * TypeScript goes: the project's own TypeScript 7 server; typescript-language-server or vtsls when the project has a
 * `typescript` package for them to load; quail's own TypeScript 7; and those two again as a last resort.
 */
export function findServer(
  spec: ServerSpec,
  cwd: string,
  allowProject: (bin: string) => boolean,
): string[] | undefined {
  if (spec.id !== 'typescript') return firstCandidate(spec, cwd, allowProject);
  const native = nativeTsServer(cwd);
  if (native && allowProject(native[0])) return native;
  const withProjectTs = projectHasTsserver(cwd) ? firstCandidate(spec, cwd, allowProject) : undefined;
  return withProjectTs ?? quailTsServer() ?? firstCandidate(spec, cwd, allowProject);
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
