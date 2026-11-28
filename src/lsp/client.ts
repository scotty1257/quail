import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { extname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { type Diagnostic, frame, type IncomingMessage, normUri, takeFrames } from './protocol';
import { languageId, type ResolvedServer } from './servers';

/** A request waiting for its reply. */
type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };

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
      text = readFileSync(path, 'utf8');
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
