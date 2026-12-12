import type { ToolResult } from '../tools/registry';
import { QUAIL_VERSION } from '../version';
import { HttpTransport } from './http';
import { StdioTransport } from './stdio';
import { type McpServerConfig, type McpTransport, PROTOCOL, type TransportEvents } from './transport';

/** A tool as a server lists it. */
export interface McpTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; title?: string };
}

/** How long the initialize handshake may take, at start and when an HTTP server's session is renewed. */
const HANDSHAKE_TIMEOUT_MS = 10_000;

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  /** HTTP only: aborts this request's POST (and its SSE reply) on timeout, interrupt or stop(). */
  http?: AbortController;
}

/** A tools/call reply (the content kinds quail renders). */
interface CallReply {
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
}

/**
 * A minimal MCP client for one server: initialize, tools/list and tools/call over JSON-RPC 2.0, on whichever transport
 * the config names (`command` for stdio, `url` for streamable HTTP).
 */
export class McpClient {
  private transport: McpTransport;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  serverInfo?: { name?: string; version?: string };
  tools: McpTool[] = [];
  error?: string;

  constructor(
    readonly name: string,
    cfg: McpServerConfig,
  ) {
    const events: TransportEvents = {
      onText: (text) => this.handleText(text),
      onClosed: (why) => this.failAll(why),
      onRequestFailed: (id, why) => this.failRequest(id, `MCP server "${this.name}": ${why}`),
      onSessionLost: () =>
        this.handshake(HANDSHAKE_TIMEOUT_MS).then(
          () => true,
          () => false,
        ),
      onRequestOpened: (id, ac) => {
        const p = this.pending.get(id);
        if (p) p.http = ac;
        return !!p;
      },
    };
    this.transport = cfg.url ? new HttpTransport(cfg, events) : new StdioTransport(cfg, events);
  }

  get alive() {
    if (this.error) return false;
    return this.transport.alive;
  }

  /** Start the server, run the handshake and list its tools (up to 500, following pages). */
  async start(timeoutMs = HANDSHAKE_TIMEOUT_MS): Promise<void> {
    this.transport.connect();
    await this.handshake(timeoutMs, true);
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

  /** The initialize handshake: the server's info, then notifications/initialized. Also run again if an HTTP session is lost. */
  private async handshake(timeoutMs: number, atStart = false) {
    // At start the timeout names the setting that raises it; a renewed HTTP session keeps the plain wording.
    const why = atStart
      ? `didn't answer within ${Math.round(timeoutMs / 1000)}s; raise startup_timeout under [mcp.servers.${this.name}]`
      : undefined;
    const init = (await this.request(
      'initialize',
      { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'quail', version: QUAIL_VERSION } },
      timeoutMs,
      undefined,
      why,
    )) as { serverInfo?: { name?: string; version?: string } };
    this.serverInfo = init.serverInfo;
    this.transport.initialized();
    this.notify('notifications/initialized');
  }

  /** Call one of the server's tools; a server that is down answers with an error result rather than throwing. */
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
    const r = (await this.request('tools/call', { name, arguments: args }, timeoutMs, signal)) as CallReply;
    return callResult(r);
  }

  stop() {
    for (const [, p] of this.pending) clearTimeout(p.timer);
    this.pending.clear();
    this.transport.stop();
  }

  private send(msg: object) {
    this.transport.send({ jsonrpc: '2.0', ...msg });
  }

  /** The server is gone: remember why, and fail everything waiting on it. */
  private failAll(why: string) {
    this.error ??= why;
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error(why));
      this.pending.delete(id);
    }
  }

  private failRequest(id: number, why: string) {
    const p = this.pending.get(id);
    if (!p) return;
    clearTimeout(p.timer);
    this.pending.delete(id);
    p.reject(new Error(why));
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

  /** `timeoutWhy`, when set, is the error text for a timeout in place of the default `<method> timed out after …`. */
  private request(
    method: string,
    params: object,
    timeoutMs: number,
    signal?: AbortSignal,
    timeoutWhy?: string,
  ): Promise<unknown> {
    if (this.error) return Promise.reject(new Error(this.error));
    // An already-aborted signal never fires 'abort' again: without this check the request would wait out its timeout.
    if (signal?.aborted) return Promise.reject(interrupted());
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.get(id)?.http?.abort();
        this.pending.delete(id);
        reject(new Error(timeoutWhy ?? `${method} timed out after ${Math.round(timeoutMs / 1000)}s`));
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

/** A tools/call reply as a tool result: text parts joined, other content named, structured content as a fallback. */
function callResult(r: CallReply): ToolResult {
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

/** The error an interrupted request rejects with; the agent loop recognises the AbortError name. */
function interrupted(): Error {
  return Object.assign(new Error('Interrupted'), { name: 'AbortError' });
}
