import { type ChildProcessWithoutNullStreams, execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { delimiter, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isProjectTrusted } from './settings';

/**
 * A small Language Server Protocol client. One server per language per project, started on first
 * use and kept warm, so go-to-definition, references, hover and diagnostics are exact and fast —
 * for C# that means Roslyn diagnostics from a resident server instead of an msbuild run per edit.
 */

interface ServerSpec {
  id: string;
  exts: string[];
  /** Candidate command lines, first one found wins. */
  candidates: string[][];
}

const SERVERS: ServerSpec[] = [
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

/**
 * Where `bin` is. A binary from the project itself (node_modules/.bin, a relative PATH entry, or any PATH entry that
 * lands inside the project or its git checkout, symlinks followed) is used only when the user trusts the project:
 * quail starts language servers on its own after an edit, and a cloned repo can ship any binary it likes. System and
 * PATH binaries outside the project need no trust.
 */
function which(bin: string, cwd: string, trusted: () => boolean): string | undefined {
  const local = join(cwd, 'node_modules', '.bin', bin);
  if (existsSync(local) && trusted()) return local;
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    const p = resolve(cwd, dir, bin);
    if (!existsSync(p)) continue;
    if (!isAbsolute(dir) || insideProject(p, cwd)) {
      if (trusted()) return p;
      continue;
    }
    return p;
  }
  return undefined;
}

const roots = new Map<string, string[]>();

/** The directories that count as the project for `cwd`: cwd and its git checkout's top level, real paths. */
function projectRoots(cwd: string): string[] {
  let r = roots.get(cwd);
  if (r) return r;
  r = [realPath(cwd)];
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

function realPath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

/** Whether `p`, as written or after following symlinks, is inside the project. */
function insideProject(p: string, cwd: string): boolean {
  const under = (child: string, root: string) => {
    const rel = relative(root, child);
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
  };
  const candidates = [resolve(p), realPath(p)];
  const all = [...projectRoots(cwd), resolve(cwd)];
  return candidates.some((c) => all.some((root) => under(c, root)));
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

/** A server the project ships in node_modules/.bin for `spec`, whether or not it may run. */
function projectServer(spec: ServerSpec, cwd: string): string | undefined {
  const native = spec.id === 'typescript' ? nativeTsServer(cwd) : undefined;
  if (native) return native[0];
  return spec.candidates.map((c) => join(cwd, 'node_modules', '.bin', c[0])).find((p) => existsSync(p));
}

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
  let trust: boolean | undefined;
  const trusted = () => (trust ??= isProjectTrusted(cwd)); // only asked when the project has a binary of its own
  if (spec.id === 'typescript') {
    const native = nativeTsServer(cwd);
    if (native && trusted()) return { id: spec.id, command: native };
  }
  for (const c of spec.candidates) {
    const bin = which(c[0], cwd, trusted);
    if (bin) return { id: spec.id, command: [bin, ...c.slice(1)] };
  }
  return undefined;
}

/** Why no server handles `file`, and what to do. With `cwd`, says when the project's own server waits for /trust. */
export function installHint(file: string, cwd?: string): string {
  const ext = extname(file).slice(1).toLowerCase();
  const spec = SERVERS.find((s) => s.exts.includes(ext));
  if (!spec) return `no language server is known for .${ext} files`;
  const hint = `no ${spec.id} language server found (install one of: ${spec.candidates.map((c) => c[0]).join(', ')}, or set [lsp] ${ext} = "<command>")`;
  const own = cwd ? projectServer(spec, cwd) : undefined;
  return own
    ? `${hint}. This project has its own in node_modules/.bin (${relative(cwd!, own)}), which quail starts once you trust the project (/trust, or \`quail trust\` in a shell)`
    : hint;
}

// ── protocol types (the parts we use) ───────────────────────────────────────

export interface Position {
  line: number;
  character: number;
}
export interface Range {
  start: Position;
  end: Position;
}
export interface Location {
  uri: string;
  range: Range;
}
export interface Diagnostic {
  range: Range;
  severity?: number;
  message: string;
  source?: string;
  code?: string | number;
}

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };

export class LspClient {
  private proc: ChildProcessWithoutNullStreams;
  private buf = Buffer.alloc(0);
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private docs = new Map<string, { version: number; text: string }>();
  private diags = new Map<string, { version?: number; items: Diagnostic[]; at: number }>();
  private diagWaiters = new Set<() => void>();
  capabilities: Record<string, unknown> = {};
  readonly started = Date.now();
  dead: string | undefined;
  stderr = '';

  constructor(
    readonly server: ResolvedServer,
    readonly root: string,
  ) {
    this.proc = spawn(server.command[0], server.command.slice(1), {
      cwd: root,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env },
    });
    this.proc.stdout.on('data', (d: Buffer) => this.onData(d));
    this.proc.stderr.on('data', (d: Buffer) => (this.stderr = (this.stderr + d.toString()).slice(-4000)));
    this.proc.on('error', (e) => this.die(e.message));
    this.proc.on('exit', (code) => this.die(`exited with code ${code}`));
    this.proc.stdin.on('error', () => {});
  }

  private die(reason: string) {
    if (this.dead) return;
    this.dead = reason;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error(`${this.server.id} language server ${reason}`));
    }
    this.pending.clear();
    for (const w of this.diagWaiters) w();
  }

  private send(msg: object) {
    if (this.dead) return;
    const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...msg }), 'utf8');
    this.proc.stdin.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii'), body]));
  }

  private onData(d: Buffer) {
    this.buf = Buffer.concat([this.buf, d]);
    for (;;) {
      const headerEnd = this.buf.indexOf('\r\n\r\n');
      if (headerEnd < 0) return;
      const m = /Content-Length:\s*(\d+)/i.exec(this.buf.subarray(0, headerEnd).toString('ascii'));
      if (!m) {
        this.buf = this.buf.subarray(headerEnd + 4);
        continue;
      }
      const len = Number(m[1]);
      if (this.buf.length < headerEnd + 4 + len) return;
      const body = this.buf.subarray(headerEnd + 4, headerEnd + 4 + len).toString('utf8');
      this.buf = this.buf.subarray(headerEnd + 4 + len);
      try {
        this.onMessage(JSON.parse(body));
      } catch {}
    }
  }

  private onMessage(msg: {
    id?: number | string;
    method?: string;
    params?: unknown;
    result?: unknown;
    error?: { message: string };
  }) {
    if (msg.method && msg.id !== undefined) {
      // Requests from the server: answer the ones that matter, null the rest.
      let result: unknown = null;
      if (msg.method === 'workspace/configuration')
        result = ((msg.params as { items?: unknown[] })?.items ?? []).map(() => null);
      else if (msg.method === 'workspace/workspaceFolders')
        result = [{ uri: pathToFileURL(this.root).href, name: 'root' }];
      this.send({ id: msg.id, result });
      return;
    }
    if (msg.method) {
      if (msg.method === 'textDocument/publishDiagnostics') {
        const p = msg.params as { uri: string; version?: number; diagnostics: Diagnostic[] };
        this.diags.set(normUri(p.uri), { version: p.version, items: p.diagnostics, at: Date.now() });
        for (const w of this.diagWaiters) w();
      }
      return;
    }
    const p = this.pending.get(Number(msg.id));
    if (!p) return;
    this.pending.delete(Number(msg.id));
    clearTimeout(p.timer);
    if (msg.error) p.reject(new Error(msg.error.message));
    else p.resolve(msg.result);
  }

  request<T = unknown>(method: string, params: unknown, timeoutMs = 15000): Promise<T> {
    if (this.dead) return Promise.reject(new Error(`${this.server.id} language server ${this.dead}`));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${this.server.id} language server: ${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.send({ id, method, params });
    });
  }

  notify(method: string, params: unknown) {
    this.send({ method, params });
  }

  async initialize(timeoutMs = 30000) {
    const rootUri = pathToFileURL(this.root).href;
    const res = await this.request<{ capabilities: Record<string, unknown> }>(
      'initialize',
      {
        processId: process.pid,
        clientInfo: { name: 'quail' },
        rootUri,
        rootPath: this.root,
        workspaceFolders: [{ uri: rootUri, name: 'root' }],
        capabilities: {
          general: { positionEncodings: ['utf-16'] },
          window: { workDoneProgress: false },
          workspace: { configuration: true, workspaceFolders: true, symbol: {} },
          textDocument: {
            synchronization: { didSave: true, dynamicRegistration: false },
            publishDiagnostics: { versionSupport: true, relatedInformation: false },
            diagnostic: { dynamicRegistration: false },
            hover: { contentFormat: ['markdown', 'plaintext'] },
            definition: { linkSupport: true },
            typeDefinition: { linkSupport: true },
            implementation: { linkSupport: true },
            references: {},
            documentSymbol: { hierarchicalDocumentSymbolSupport: true },
          },
        },
        initializationOptions: {},
      },
      timeoutMs,
    );
    this.capabilities = res?.capabilities ?? {};
    this.notify('initialized', {});
  }

  /** Make sure the server sees the file as it is on disk now. */
  sync(path: string): string {
    const uri = pathToFileURL(path).href;
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch {
      return uri;
    }
    const doc = this.docs.get(uri);
    if (!doc) {
      this.docs.set(uri, { version: 1, text });
      const ext = extname(path).slice(1).toLowerCase();
      this.notify('textDocument/didOpen', {
        textDocument: { uri, languageId: LANGUAGE_ID[ext] ?? ext, version: 1, text },
      });
    } else if (doc.text !== text) {
      doc.version++;
      doc.text = text;
      this.notify('textDocument/didChange', {
        textDocument: { uri, version: doc.version },
        contentChanges: [{ text }],
      });
      this.notify('textDocument/didSave', { textDocument: { uri }, text });
    }
    return uri;
  }

  /** Current diagnostics for a file, waiting (briefly) for the server to analyze the latest version. */
  async diagnostics(path: string, waitMs = 6000): Promise<Diagnostic[]> {
    const before = Date.now();
    const uri = this.sync(path);
    const version = this.docs.get(uri)?.version;
    if (this.capabilities.diagnosticProvider) {
      try {
        const r = await this.request<{ kind: string; items?: Diagnostic[] }>(
          'textDocument/diagnostic',
          { textDocument: { uri } },
          waitMs,
        );
        if (r?.items) return r.items;
      } catch {}
    }
    const fresh = () => {
      const d = this.diags.get(normUri(uri));
      if (!d) return false;
      return d.version !== undefined && version !== undefined ? d.version >= version : d.at >= before;
    };
    const deadline = before + waitMs;
    while (!fresh() && !this.dead && Date.now() < deadline) await this.waitForDiagnostics(deadline - Date.now());
    // Servers often publish twice (syntax first, then semantic); give the second one a moment.
    if (fresh()) await this.waitForDiagnostics(400);
    return this.diags.get(normUri(uri))?.items ?? [];
  }

  private waitForDiagnostics(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(t);
        this.diagWaiters.delete(done);
        resolve();
      };
      const t = setTimeout(done, Math.max(0, ms));
      this.diagWaiters.add(done);
    });
  }

  /** Diagnostics already published for files other than `path` (servers analyze dependents too). */
  otherDiagnostics(path: string): [string, Diagnostic[]][] {
    const self = normUri(pathToFileURL(path).href);
    return [...this.diags].filter(([u, d]) => u !== self && d.items.length).map(([u, d]) => [u, d.items]);
  }

  shutdown() {
    if (this.dead) return;
    this.request('shutdown', null, 2000)
      .catch(() => {})
      .finally(() => {
        this.notify('exit', null);
        setTimeout(() => this.proc.kill(), 500).unref();
      });
  }

  kill() {
    try {
      this.proc.kill();
    } catch {}
  }
}

const normUri = (u: string) => {
  try {
    return pathToFileURL(fileURLToPath(u)).href;
  } catch {
    return u;
  }
};

// ── manager ─────────────────────────────────────────────────────────────────

const clients = new Map<string, Promise<LspClient>>();
const failures = new Map<string, string>();

process.on('exit', () => {
  for (const c of clients.values())
    void c.then(
      (x) => x.kill(),
      () => {},
    );
});

/** The running client for `file`, starting its server if needed. Rejects with a readable reason when unavailable. */
export function lspFor(cwd: string, file: string, overrides: Record<string, string> = {}): Promise<LspClient> {
  const server = serverFor(file, cwd, overrides);
  if (!server) return Promise.reject(new Error(installHint(file, cwd)));
  const key = `${cwd}\0${server.id}`;
  const failed = failures.get(key);
  if (failed) return Promise.reject(new Error(failed));
  let p = clients.get(key);
  if (!p) {
    const client = new LspClient(server, cwd);
    p = client.initialize().then(
      () => client,
      (e: Error) => {
        const reason = `${server.id} language server (${server.command[0]}) failed to start: ${client.dead ?? e.message}${client.stderr ? `\n${client.stderr.trim().split('\n').slice(-3).join('\n')}` : ''}`;
        failures.set(key, reason);
        clients.delete(key);
        client.kill();
        throw new Error(reason);
      },
    );
    clients.set(key, p);
  }
  return p.then((c) => {
    if (c.dead) {
      clients.delete(key);
      throw new Error(`${server.id} language server ${c.dead}`);
    }
    return c;
  });
}

/** A started client if one is already up (never starts a server). */
export async function runningLsp(
  cwd: string,
  file: string,
  overrides: Record<string, string> = {},
): Promise<LspClient | undefined> {
  const server = serverFor(file, cwd, overrides);
  const p = server && clients.get(`${cwd}\0${server.id}`);
  return p ? p.catch(() => undefined) : undefined;
}

export function shutdownAll() {
  for (const c of clients.values())
    void c.then(
      (x) => x.shutdown(),
      () => {},
    );
  clients.clear();
}

// ── formatting helpers ──────────────────────────────────────────────────────

export function uriToRel(uri: string, cwd: string): string {
  try {
    const p = fileURLToPath(uri);
    const r = relative(cwd, p);
    return r.startsWith('..') ? p : r;
  } catch {
    return uri;
  }
}

const SEVERITY = ['', 'error', 'warning', 'info', 'hint'];

export function formatDiagnostics(file: string, diags: Diagnostic[], minSeverity = 1, max = 25): string {
  const shown = diags
    .filter((d) => (d.severity ?? 1) <= minSeverity)
    .sort((a, b) => a.range.start.line - b.range.start.line);
  const lines = shown.slice(0, max).map((d) => {
    const code = d.code !== undefined ? ` ${d.source ? `${d.source} ` : ''}${d.code}` : d.source ? ` ${d.source}` : '';
    return `${file}:${d.range.start.line + 1}:${d.range.start.character + 1}: ${SEVERITY[d.severity ?? 1] || 'error'}${code}: ${d.message.split('\n').join(' ').slice(0, 300)}`;
  });
  if (shown.length > max) lines.push(`… ${shown.length - max} more`);
  return lines.join('\n');
}
