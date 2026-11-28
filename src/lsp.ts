import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { extname, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { findServer, projectServerBinaries, SERVERS } from './lspfind';
import { isProjectTrusted, isServerTrusted } from './settings';

/**
 * A small Language Server Protocol client. One server per language per project, started on first
 * use and kept warm, so go-to-definition, references, hover and diagnostics are exact and fast —
 * for C# that means Roslyn diagnostics from a resident server instead of an msbuild run per edit.
 */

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
/**
 * Why a server failed to start, and when. A failed start is remembered so every edit doesn't respawn a broken server,
 * but only for LSP_FAILURE_TTL_MS: a cold start that timed out once (a big project, a busy machine) is tried again.
 */
const failures = new Map<string, { reason: string; at: number }>();

/** How long a failed start is remembered before quail tries the server again. */
export const LSP_FAILURE_TTL_MS = 60_000;

/** The clock failures are timed with; tests replace `now`. */
export const lspClock = { now: () => Date.now() };
/** Every server process started, held directly: at exit there is no later tick for a promise to resolve in. */
const spawned = new Set<LspClient>();

/** Kill every language server now (synchronously), for quail's shutdown. */
export function killAllLsp() {
  for (const c of spawned) c.kill();
  spawned.clear();
  clients.clear();
}
process.on('exit', killAllLsp);

/** The running client for `file`, starting its server if needed. Rejects with a readable reason when unavailable. */
export function lspFor(cwd: string, file: string, overrides: Record<string, string> = {}): Promise<LspClient> {
  const server = serverFor(file, cwd, overrides);
  if (!server) return Promise.reject(new Error(installHint(file, cwd)));
  const key = `${cwd}\0${server.id}`;
  const failed = failures.get(key);
  if (failed && lspClock.now() - failed.at < LSP_FAILURE_TTL_MS) return Promise.reject(new Error(failed.reason));
  failures.delete(key);
  let p = clients.get(key);
  if (!p) {
    const client = new LspClient(server, cwd);
    spawned.add(client);
    p = client.initialize().then(
      () => client,
      (e: Error) => {
        const reason = `${server.id} language server (${server.command[0]}) failed to start: ${client.dead ?? e.message}${client.stderr ? `\n${client.stderr.trim().split('\n').slice(-3).join('\n')}` : ''}`;
        failures.set(key, { reason, at: lspClock.now() });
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
