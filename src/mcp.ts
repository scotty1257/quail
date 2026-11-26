import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { z } from 'zod';
import type { Config } from './config';
import { defineTool, type Risk, type ToolDef, type ToolResult } from './tools/registry';

/**
 * A minimal MCP client (stdio transport, JSON-RPC 2.0, one JSON message per line): initialize, tools/list and
 * tools/call. Servers come from [mcp.servers] in the config; their tools join the long tail (tool_search /
 * call_tool in code mode), named <server>_<tool>.
 */

export interface McpServerConfig {
  command: string;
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
}

const PROTOCOL = '2025-06-18';

export class McpClient {
  private child?: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private buf = '';
  private stderr = '';
  serverInfo?: { name?: string; version?: string };
  tools: McpTool[] = [];
  error?: string;

  constructor(
    readonly name: string,
    private cfg: McpServerConfig,
  ) {}

  get alive() {
    return !!this.child && this.child.exitCode === null && !this.error;
  }

  async start(timeoutMs = 10_000): Promise<void> {
    const child = spawn(this.cfg.command, this.cfg.args ?? [], {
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
    child.on('exit', (code) => failAll(`exited${code !== null ? ` with code ${code}` : ''}${this.stderr.trim() ? `: ${this.stderr.trim().split('\n').at(-1)}` : ''}`));

    const init = (await this.request(
      'initialize',
      { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'quail', version: '0.4' } },
      timeoutMs,
    )) as { serverInfo?: { name?: string; version?: string } };
    this.serverInfo = init.serverInfo;
    this.notify('notifications/initialized');
    this.tools = [];
    let cursor: string | undefined;
    do {
      const page = (await this.request('tools/list', cursor ? { cursor } : {}, timeoutMs)) as { tools?: McpTool[]; nextCursor?: string };
      this.tools.push(...(page.tools ?? []));
      cursor = page.nextCursor;
    } while (cursor && this.tools.length < 500);
  }

  async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal, timeoutMs = 120_000): Promise<ToolResult> {
    if (!this.alive) return { output: `MCP server "${this.name}" is not running${this.error ? ` (${this.error})` : ''}.`, isError: true, summary: 'server down' };
    const r = (await this.request('tools/call', { name, arguments: args }, timeoutMs, signal)) as {
      content?: { type: string; text?: string; resource?: { uri?: string; text?: string }; mimeType?: string; uri?: string; name?: string }[];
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
    return { output: output || '(no output)', isError: !!r.isError, summary: r.isError ? first.slice(0, 80) || 'error' : `${output.split('\n').length} lines` };
  }

  stop() {
    for (const [, p] of this.pending) clearTimeout(p.timer);
    this.pending.clear();
    try {
      this.child?.stdin.end();
      this.child?.kill();
    } catch {}
  }

  private send(msg: object) {
    this.child?.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  }

  private notify(method: string, params?: object) {
    this.send({ method, ...(params ? { params } : {}) });
  }

  private request(method: string, params: object, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    if (this.error) return Promise.reject(new Error(this.error));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      signal?.addEventListener(
        'abort',
        () => {
          if (!this.pending.has(id)) return;
          clearTimeout(timer);
          this.pending.delete(id);
          this.notify('notifications/cancelled', { requestId: id, reason: 'interrupted' });
          reject(Object.assign(new Error('Interrupted'), { name: 'AbortError' }));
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
      if (!line) continue;
      let msg: { id?: number | string; method?: string; result?: unknown; error?: { message?: string; code?: number } };
      try {
        msg = JSON.parse(line);
      } catch {
        continue; // servers sometimes log to stdout
      }
      if (msg.method !== undefined) {
        // A request from the server: answer pings, decline the rest.
        if (msg.id !== undefined)
          this.send(msg.method === 'ping' ? { id: msg.id, result: {} } : { id: msg.id, error: { code: -32601, message: `quail does not support ${msg.method}` } });
        continue;
      }
      const p = typeof msg.id === 'number' ? this.pending.get(msg.id) : undefined;
      if (!p) continue;
      clearTimeout(p.timer);
      this.pending.delete(msg.id as number);
      if (msg.error) p.reject(new Error(msg.error.message ?? `error ${msg.error.code}`));
      else p.resolve(msg.result);
    }
  }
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
        const first = Object.values(a as Record<string, unknown>).find((v) => typeof v === 'string' || typeof v === 'number');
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
export async function startMcp(config: Config, timeoutMs = 10_000): Promise<{ started: string[]; failed: { name: string; error: string }[] }> {
  const servers = Object.entries(config.mcp?.servers ?? {}).filter(([, s]) => s && s.enabled !== false && s.command);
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
  return { started: mcpClients().filter((c) => c.alive).map((c) => c.name), failed };
}

export function stopMcp() {
  for (const c of clients.values()) c.stop();
}

/** Markdown for /mcp. */
export function mcpReport(): string {
  const all = mcpClients();
  if (!all.length) return '_No MCP servers. Add them under `[mcp.servers.<name>]` in the config (`command`, `args`, `env`)._';
  const lines = ['**MCP servers**', ''];
  for (const c of all) {
    lines.push(
      c.alive
        ? `- ✓ **${c.name}**${c.serverInfo?.name ? ` (${c.serverInfo.name}${c.serverInfo.version ? ` ${c.serverInfo.version}` : ''})` : ''} — ${c.tools.length} tool${c.tools.length === 1 ? '' : 's'}`
        : `- ✗ **${c.name}** — ${c.error ?? 'not running'}`,
    );
    if (c.alive) for (const t of c.tools.slice(0, 30)) lines.push(`  - \`${mcpToolName(c.name, t.name)}\`${t.annotations?.readOnlyHint ? ' (read-only)' : ''} — ${(t.description ?? '').split('\n')[0].slice(0, 90)}`);
  }
  return lines.join('\n');
}
