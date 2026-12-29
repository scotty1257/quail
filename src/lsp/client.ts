import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { extname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inOneLook, realRoot } from '../pathutil';
import { type Confinement, canSandbox, confinement, isInQuailsSandbox, tooBroadFolder } from '../sandbox';
import { languageServerEnv } from '../util/childenv';
import { readPlainFileSync } from '../util/plainfile';
import { type Diagnostic, frame, type IncomingMessage, normUri, takeFrames } from './protocol';
import { languageId, type ResolvedServer } from './servers';

/** A request waiting for its reply. */
type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };

/**
 * How long a server that has published for a file before may stay silent after an edit before the edit's feedback
 * takes that as "clean". Some servers publish only when there are errors, so a clean edit would otherwise wait the
 * whole deadline (6 s, or 14 s on a cold start) for a publish that never comes. A slow server's errors are missed for
 * that one edit, which is why only edit feedback opts in: code_nav's diagnostics action must not call a file clean
 * because the server was slow.
 */
export const QUIET_MS = 1500;

/** What holds a language server, as it holds the commands of the project that run unasked. */
export interface ServerLimits {
  /** For a conversation that has read a secret: without the network, which only a sandbox can cut off. */
  isOffline?: boolean;
  /** `sandbox` in config.toml: without it the commands that run unasked have no sandbox, so a server has none either. */
  isSandboxed?: boolean;
}

/**
 * What puts a language server in the sandbox of a command of the project at `root`. A server does what files say that
 * such a command can write: rust-analyzer builds the project (build.rs, macros, .cargo/config.toml) and is started by
 * rustup, which takes a toolchain from the project; TypeScript's has npm install types in ~/Library/Caches, by the
 * .npmrc there; others load the project's own compiler. It starts by itself at the first edit, so without this a
 * program that a command planted would run with all that the owner may do.
 *
 * Throws where the sandbox would close nothing off, as in the home folder: there no server runs. So it does for one that
 * has to be offline in a quail that a command started: the sandbox around that quail may have the network, and quail
 * can't put another one in there.
 */
function serverSandbox(root: string, { isOffline = false, isSandboxed = true }: ServerLimits): Confinement {
  if (!canSandbox || !isSandboxed) return { words: [], env: {} };
  if (isOffline && isInQuailsSandbox())
    throw new Error(
      "the conversation has read a secret, so it must not have the network, and quail can't switch that off in the sandbox of another quail",
    );
  // In one look, so that the folder that is opened is the one that was judged.
  return inOneLook(() => {
    const folder = tooBroadFolder(root);
    if (folder)
      throw new Error(
        `quail runs it in the sandbox, where it can write anywhere in the project folder, and that is ${folder}`,
      );
    // By the real path, as for a command of the project: the owner may have opened it through a link.
    return confinement(realRoot(root), [], { isOffline, keepsProject: true });
  });
}

/**
 * One running language server and the JSON-RPC session with it: requests with timeouts, the documents it has open,
 * and the diagnostics it has published. A dead server (crashed, exited) fails every pending and later request.
 */
export class LspClient {
  private proc: ChildProcessWithoutNullStreams;
  private buf: Buffer = Buffer.alloc(0);
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private docs = new Map<string, { version: number; text: string }>();
  private diags = new Map<string, { version?: number; items: Diagnostic[]; at: number }>();
  private diagWaiters = new Set<() => void>();
  capabilities: Record<string, unknown> = {};
  readonly started = Date.now();
  /** Whether it was cut off from the network when it started, which it then is until it ends. */
  readonly isOffline: boolean;
  dead: string | undefined;
  stderr = '';

  /** Starts it within its `limits`. Throws when it can't have the sandbox it needs (serverSandbox). */
  constructor(
    readonly server: ResolvedServer,
    readonly root: string,
    limits: ServerLimits = {},
  ) {
    const sandbox = serverSandbox(root, limits);
    this.isOffline = !!limits.isOffline && sandbox.words.length > 0;
    const [program = '', ...args] = [...sandbox.words, ...server.command];
    this.proc = spawn(program, args, {
      cwd: root,
      stdio: ['pipe', 'pipe', 'pipe'],
      // A language server runs project code paths but needs no keys: the minimal environment plus where the
      // toolchains are (see languageServerEnv), and what its own command needs (ELECTRON_RUN_AS_NODE in the app).
      env: { ...languageServerEnv(), ...server.env, ...sandbox.env },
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
    this.proc.stdin.write(frame(msg));
  }

  private onData(d: Buffer) {
    const { bodies, rest } = takeFrames(Buffer.concat([this.buf, d]));
    this.buf = rest;
    for (const body of bodies) {
      try {
        this.onMessage(JSON.parse(body));
      } catch {}
    }
  }

  private onMessage(msg: IncomingMessage) {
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

  /** Send a request; rejects when the server answers with an error, dies, or takes longer than `timeoutMs`. */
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

  /** Send a notification (no reply). */
  notify(method: string, params: unknown) {
    this.send({ method, params });
  }

  /** The LSP handshake: announce what quail understands and record what the server can do. */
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
      text = readPlainFileSync(path).toString('utf8');
    } catch {
      return uri;
    }
    const doc = this.docs.get(uri);
    if (!doc) {
      this.docs.set(uri, { version: 1, text });
      const ext = extname(path).slice(1).toLowerCase();
      this.notify('textDocument/didOpen', {
        textDocument: { uri, languageId: languageId(ext), version: 1, text },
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

  /**
   * Diagnostics for a file's current text. Resolves to:
   * - the items the server published for this version (or for the file after the edit was sent, when it sends no
   *   version);
   * - [] when `quietMs` is given and the server, having published for this file before, stays quiet that long;
   * - undefined ("not checked") when neither happens before `waitMs`. Never the items of an older version, which
   *   would show a small model errors its edit has already fixed.
   */
  async diagnostics(path: string, waitMs = 6000, quietMs?: number): Promise<Diagnostic[] | undefined> {
    const before = Date.now();
    const uri = this.sync(path);
    const key = normUri(uri);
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
      const d = this.diags.get(key);
      if (!d) return false;
      return d.version !== undefined && version !== undefined ? d.version >= version : d.at >= before;
    };
    // A server that has never published for this file may still be starting: it gets the whole deadline.
    const knewFile = quietMs !== undefined && this.diags.has(key);
    const deadline = before + waitMs;
    const quietEnd = before + (quietMs ?? 0);
    const quiet = () => knewFile && (this.diags.get(key)?.at ?? 0) < before;
    while (!fresh() && !this.dead && Date.now() < deadline) {
      if (quiet() && Date.now() >= quietEnd) break;
      const wake = quiet() ? Math.min(deadline, quietEnd) : deadline;
      await this.waitForDiagnostics(wake - Date.now());
    }
    if (fresh()) {
      // Servers often publish twice (syntax first, then semantic); give the second one a moment.
      await this.waitForDiagnostics(400);
      return this.diags.get(key)?.items ?? [];
    }
    if (quiet() && Date.now() >= quietEnd) return [];
    return undefined;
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

  /** Ask the server to exit politely, killing it half a second after. */
  shutdown() {
    if (this.dead) return;
    this.request('shutdown', null, 2000)
      .catch(() => {})
      .finally(() => {
        this.notify('exit', null);
        setTimeout(() => this.proc.kill(), 500).unref();
      });
  }

  /** Kill the server process now. */
  kill() {
    try {
      this.proc.kill();
    } catch {}
  }
}
