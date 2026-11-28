import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { z } from 'zod';
import type { Config } from './config';
import { defineTool, type Risk, type ToolDef, type ToolResult } from './tools/registry';

/**
 * A minimal MCP client: initialize, tools/list and tools/call over stdio (JSON-RPC 2.0, one JSON message per
 * line) or streamable HTTP (POST per message; JSON or SSE replies; Mcp-Session-Id). Servers come from [mcp.servers] in the config; their tools join the long tail (tool_search /
 * call_tool in code mode), named <server>_<tool>.
 */

export interface McpServerConfig {
  /** stdio: the program to run. */
  command?: string;
  /** Streamable HTTP: the server's MCP endpoint (instead of command). */
  url?: string;
  /** Extra HTTP headers, e.g. { Authorization = "Bearer …" }. Values like "$NAME" are read from the environment. */
  headers?: Record<string, string>;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  /** false: keep it in the config but don't start it. */
  enabled?: boolean;
  /** Tools from this server run without asking (default: only those the server marks read-only). */
  trust?: boolean;
}

interface McpTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; title?: string };
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  /** HTTP only: aborts this request's POST (and its SSE reply) on timeout, interrupt or stop(). */
  http?: AbortController;
}

const PROTOCOL = '2025-06-18';

/** How long a notification's POST (which nobody waits on) or the closing DELETE may stay open. */
const FIRE_AND_FORGET_MS = 10_000;

export class McpClient {
  private child?: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private buf = '';
  /** Every open HTTP fetch, so stop() can close them all. */
  private inflight = new Set<AbortController>();
  private stderr = '';
  serverInfo?: { name?: string; version?: string };
  tools: McpTool[] = [];
  error?: string;

  constructor(
    readonly name: string,
    private cfg: McpServerConfig,
  ) {}

  private sessionId?: string;
  private initialized = false;

  get alive() {
    if (this.error) return false;
    return this.cfg.url ? this.initialized : !!this.child && this.child.exitCode === null;
  }

  async start(timeoutMs = 10_000): Promise<void> {
    if (!this.cfg.url) this.spawnServer();
    const init = (await this.request(
      'initialize',
      { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'quail', version: '0.4' } },
      timeoutMs,
    )) as { serverInfo?: { name?: string; version?: string } };
    this.serverInfo = init.serverInfo;
    this.initialized = true;
    this.notify('notifications/initialized');
    this.tools = [];
    let cursor: string | undefined;
    do {
      const page = (await this.request('tools/list', cursor ? { cursor } : {}, timeoutMs)) as {
        tools?: McpTool[];
        nextCursor?: string;
      };
      this.tools.push(...(page.tools ?? []));
      cursor = page.nextCursor;
    } while (cursor && this.tools.length < 500);
  }

  private spawnServer() {
    const child = spawn(this.cfg.command!, this.cfg.args ?? [], {
      cwd: this.cfg.cwd,
      env: { ...process.env, ...this.cfg.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d: string) => this.onData(d));
    child.stderr.on('data', (d: Buffer) => (this.stderr = (this.stderr + d.toString()).slice(-4000)));
    child.stdin.on('error', () => {});
    const failAll = (why: string) => {
      this.error ??= why;
      for (const [id, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error(why));
        this.pending.delete(id);
      }
    };
    child.on('error', (e) => failAll(`could not start \`${this.cfg.command}\`: ${e.message}`));
    child.on('exit', (code) =>
      failAll(
        `exited${code !== null ? ` with code ${code}` : ''}${this.stderr.trim() ? `: ${this.stderr.trim().split('\n').at(-1)}` : ''}`,
      ),
    );
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs = 120_000,
  ): Promise<ToolResult> {
    if (!this.alive)
      return {
        output: `MCP server "${this.name}" is not running${this.error ? ` (${this.error})` : ''}.`,
        isError: true,
        summary: 'server down',
      };
    const r = (await this.request('tools/call', { name, arguments: args }, timeoutMs, signal)) as {
      content?: {
        type: string;
        text?: string;
        resource?: { uri?: string; text?: string };
        mimeType?: string;
        uri?: string;
        name?: string;
      }[];
      structuredContent?: unknown;
      isError?: boolean;
    };
    const parts = (r.content ?? []).map((c) => {
      if (c.type === 'text') return c.text ?? '';
      if (c.type === 'resource') return c.resource?.text ?? `[resource ${c.resource?.uri ?? ''}]`;
      if (c.type === 'resource_link') return `[${c.name ?? 'resource'}: ${c.uri ?? ''}]`;
      return `[${c.type}${c.mimeType ? ` ${c.mimeType}` : ''} omitted]`;
    });
    let output = parts.join('\n').trim();
    if (!output && r.structuredContent !== undefined) output = JSON.stringify(r.structuredContent, null, 2);
    const first = output.split('\n')[0] ?? '';
    return {
      output: output || '(no output)',
      isError: !!r.isError,
      summary: r.isError ? first.slice(0, 80) || 'error' : `${output.split('\n').length} lines`,
    };
  }

  stop() {
    for (const [, p] of this.pending) clearTimeout(p.timer);
    this.pending.clear();
    for (const ac of this.inflight) ac.abort();
    this.inflight.clear();
    if (this.cfg.url && this.sessionId)
      void fetch(this.cfg.url, {
        method: 'DELETE',
        headers: this.httpHeaders(),
        signal: AbortSignal.timeout(FIRE_AND_FORGET_MS),
      }).catch(() => {});
    try {
      this.child?.stdin.end();
      this.child?.kill();
    } catch {}
  }

  private send(msg: object) {
    const body = { jsonrpc: '2.0', ...msg } as { jsonrpc: string; id?: number; method?: string };
    if (this.cfg.url) void this.postGuarded(body);
    else this.child?.stdin.write(JSON.stringify(body) + '\n');
  }

  /** Environment variables named in `headers` that aren't set (reported with an auth failure). */
  private missingEnv(): string[] {
    return [
      ...new Set(
        Object.values(this.cfg.headers ?? {}).flatMap((v) => [...v.matchAll(/\$([A-Z_][A-Z0-9_]*)/g)].map((m) => m[1])),
      ),
    ].filter((n) => !process.env[n]);
  }

  private httpHeaders(): Record<string, string> {
    const extra = Object.fromEntries(
      Object.entries(this.cfg.headers ?? {}).map(([k, v]) => [
        k,
        v.replace(/\$([A-Z_][A-Z0-9_]*)/g, (_, n: string) => process.env[n] ?? ''),
      ]),
    );
    return {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(this.sessionId ? { 'mcp-session-id': this.sessionId } : {}),
      ...(this.initialized ? { 'mcp-protocol-version': PROTOCOL } : {}),
      ...extra,
    };
  }

  /**
   * Run one POST with its own AbortController. A request's controller is handed to its pending entry, so the timeout
   * and an interrupt close the connection; a notification's closes itself after FIRE_AND_FORGET_MS. Nothing escapes:
   * send() doesn't await this, and an unhandled rejection would make Node exit quail.
   */
  private async postGuarded(body: { id?: number; method?: string }) {
    const ac = new AbortController();
    this.inflight.add(ac);
    const p = typeof body.id === 'number' ? this.pending.get(body.id) : undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (p) p.http = ac;
    else {
      timer = setTimeout(() => ac.abort(), FIRE_AND_FORGET_MS);
      timer.unref?.();
    }
    const fail = (why: string) => {
      const p = typeof body.id === 'number' ? this.pending.get(body.id) : undefined;
      if (!p) return;
      clearTimeout(p.timer);
      this.pending.delete(body.id!);
      p.reject(new Error(why));
    };
    try {
      await this.post(body, ac.signal, fail);
    } catch (e) {
      fail(`the reply broke: ${(e as Error).message}`);
    } finally {
      clearTimeout(timer);
      this.inflight.delete(ac);
    }
  }

  /** Streamable HTTP: one POST per message; the reply is empty (202), JSON, or an SSE stream of messages. */
  private async post(body: { id?: number; method?: string }, signal: AbortSignal, fail: (why: string) => void) {
    let res: Response;
    try {
      res = await fetch(this.cfg.url!, {
        method: 'POST',
        headers: this.httpHeaders(),
        body: JSON.stringify(body),
        signal,
      });
    } catch (e) {
      return fail(`can't reach ${this.cfg.url}: ${(e as Error).message}`);
    }
    const sid = res.headers.get('mcp-session-id');
    if (sid) this.sessionId = sid;
    if (res.status === 202 || res.status === 204) return;
    if (!res.ok) {
      const missing = this.missingEnv();
      const auth =
        res.status === 401 || res.status === 403
          ? missing.length
            ? ` (${missing.map((n) => `$${n}`).join(', ')} not set)`
            : ' (check headers / token)'
          : '';
      return fail(`HTTP ${res.status}${auth}: ${(await res.text().catch(() => '')).slice(0, 200)}`);
    }
    const type = res.headers.get('content-type') ?? '';
    if (type.includes('text/event-stream') && res.body) {
      const decoder = new TextDecoder();
      let buf = '';
      try {
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          buf += decoder.decode(chunk, { stream: true });
          let end: number;
          while ((end = buf.search(/\r?\n\r?\n/)) >= 0) {
            const event = buf.slice(0, end);
            buf = buf.slice(end).replace(/^\r?\n\r?\n/, '');
            const data = event
              .split(/\r?\n/)
              .filter((l) => l.startsWith('data:'))
              .map((l) => l.slice(5).replace(/^ /, ''))
              .join('\n');
            if (data) this.handleText(data);
          }
        }
      } catch (e) {
        return fail(`the reply stream broke: ${(e as Error).message}`);
      }
      // A stream that closed without our answer would otherwise wait out the whole timeout.
      return fail('the server closed the reply stream without answering');
    }
    let text: string;
    try {
      text = await res.text();
    } catch (e) {
      return fail(`the reply broke: ${(e as Error).message}`);
    }
    this.handleText(text);
  }

  /** One JSON-RPC message (or a batch) from the server. */
  private handleText(text: string) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return; // servers sometimes log to stdout
    }
    for (const m of Array.isArray(parsed) ? parsed : [parsed])
      this.handleMessage(m as Parameters<McpClient['handleMessage']>[0]);
  }

  private notify(method: string, params?: object) {
    this.send({ method, ...(params ? { params } : {}) });
  }

  private request(method: string, params: object, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    if (this.error) return Promise.reject(new Error(this.error));
    // An already-aborted signal never fires 'abort' again: without this check the request would wait out its timeout.
    if (signal?.aborted) return Promise.reject(interrupted());
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.get(id)?.http?.abort();
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      signal?.addEventListener(
        'abort',
        () => {
          const p = this.pending.get(id);
          if (!p) return;
          clearTimeout(timer);
          p.http?.abort();
          this.pending.delete(id);
          this.notify('notifications/cancelled', { requestId: id, reason: 'interrupted' });
          reject(interrupted());
        },
        { once: true },
      );
      this.send({ id, method, params });
    });
  }

  private onData(d: string) {
    this.buf += d;
    let nl: number;
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (line) this.handleText(line);
    }
  }

  private handleMessage(msg: {
    id?: number | string;
    method?: string;
    result?: unknown;
    error?: { message?: string; code?: number };
  }) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.method !== undefined) {
      // A request from the server: answer pings, decline the rest.
      if (msg.id !== undefined)
        this.send(
          msg.method === 'ping'
            ? { id: msg.id, result: {} }
            : { id: msg.id, error: { code: -32601, message: `quail does not support ${msg.method}` } },
        );
      return;
    }
    const p = typeof msg.id === 'number' ? this.pending.get(msg.id) : undefined;
    if (!p) return;
    clearTimeout(p.timer);
    this.pending.delete(msg.id as number);
    if (msg.error) p.reject(new Error(msg.error.message ?? `error ${msg.error.code}`));
    else p.resolve(msg.result);
  }
}

/** The error an interrupted request rejects with; the agent loop recognises the AbortError name. */
function interrupted(): Error {
  return Object.assign(new Error('Interrupted'), { name: 'AbortError' });
}

/** `<server>_<tool>`, reduced to the characters tool names allow, at most 64 long. */
export function mcpToolName(server: string, tool: string): string {
  return `${server}_${tool}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
}

/** A zod object for an MCP input schema; anything zod can't convert accepts any arguments. */
function schemaFor(input: Record<string, unknown> | undefined): z.ZodObject {
  if (input && input.type === 'object') {
    try {
      const s = z.fromJSONSchema(input as Parameters<typeof z.fromJSONSchema>[0]);
      if (s instanceof z.ZodObject) return s;
    } catch {}
  }
  return z.looseObject({});
}

export function mcpToolDefs(client: McpClient, trust = false): ToolDef[] {
  return client.tools.map((t) => {
    const risk: Risk = trust || t.annotations?.readOnlyHint ? 'safe' : 'exec';
    return defineTool({
      name: mcpToolName(client.name, t.name),
      description: `${(t.description ?? t.annotations?.title ?? t.name).split('\n')[0].slice(0, 300)} (MCP: ${client.name})`,
      schema: schemaFor(t.inputSchema),
      risk,
      tier: 'extra',
      label: (a) => {
        const first = Object.values(a as Record<string, unknown>).find(
          (v) => typeof v === 'string' || typeof v === 'number',
        );
        return first !== undefined ? String(first).slice(0, 80) : '';
      },
      run: (args, ctx) => client.callTool(t.name, args as Record<string, unknown>, ctx.signal),
    });
  });
}

// ── the session-wide set of servers ─────────────────────────────────────────

const clients = new Map<string, McpClient>();
let defs: ToolDef[] = [];

/** Tools from the servers started by startMcp (empty without any). */
export function mcpTools(): ToolDef[] {
  return defs;
}

export function mcpClients(): McpClient[] {
  return [...clients.values()];
}

/**
 * Start every enabled server in [mcp.servers] in parallel and list their tools. A server that fails to start is
 * reported, not fatal. Call before the first session is created: tools are part of the cached prompt prefix.
 */
export async function startMcp(
  config: Config,
  timeoutMs = 10_000,
): Promise<{ started: string[]; failed: { name: string; error: string }[] }> {
  const servers = Object.entries(config.mcp?.servers ?? {}).filter(
    ([, s]) => s && s.enabled !== false && (s.command || s.url),
  );
  const failed: { name: string; error: string }[] = [];
  await Promise.all(
    servers.map(async ([name, cfg]) => {
      const c = new McpClient(name, cfg);
      clients.set(name, c);
      try {
        await c.start(timeoutMs);
      } catch (e) {
        c.error ??= (e as Error).message;
        c.stop();
        failed.push({ name, error: c.error });
      }
    }),
  );
  defs = mcpClients()
    .filter((c) => c.alive)
    .flatMap((c) => mcpToolDefs(c, !!config.mcp.servers[c.name]?.trust));
  process.once('exit', stopMcp);
  return {
    started: mcpClients()
      .filter((c) => c.alive)
      .map((c) => c.name),
    failed,
  };
}

export function stopMcp() {
  for (const c of clients.values()) c.stop();
}

/** Markdown for /mcp. */
export function mcpReport(): string {
  const all = mcpClients();
  if (!all.length)
    return '_No MCP servers. Add them under `[mcp.servers.<name>]` in the config (`command`, `args`, `env`, or `url` and `headers`)._';
  const lines = ['**MCP servers**', ''];
  for (const c of all) {
    lines.push(
      c.alive
        ? `- ✓ **${c.name}**${c.serverInfo?.name ? ` (${c.serverInfo.name}${c.serverInfo.version ? ` ${c.serverInfo.version}` : ''})` : ''} — ${c.tools.length} tool${c.tools.length === 1 ? '' : 's'}`
        : `- ✗ **${c.name}** — ${c.error ?? 'not running'}`,
    );
    if (c.alive)
      for (const t of c.tools.slice(0, 30))
        lines.push(
          `  - \`${mcpToolName(c.name, t.name)}\`${t.annotations?.readOnlyHint ? ' (read-only)' : ''} — ${(t.description ?? '').split('\n')[0].slice(0, 90)}`,
        );
  }
  return lines.join('\n');
}
