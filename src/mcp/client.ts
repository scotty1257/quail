import { relative } from 'node:path';
import { CARD_MAX_TITLE, type TableCard, tableFromJson } from '../interaction/card';
import { plainLabel } from '../interaction/plainline';
import type { ShownImage, ToolResult } from '../tools/registry';
import { MAX_TOOL_IMAGE_BYTES, saveToolImage } from '../tools/toolimages';
import { uprightPhoto } from '../util/convertpicture';
import { countOf } from '../util/count';
import { withoutOwnKey } from '../util/http';
import { QUAIL_VERSION } from '../version';
import { HttpTransport } from './http';
import { StdioTransport } from './stdio';
import { type McpServerConfig, type McpTransport, PROTOCOL, type TransportEvents } from './transport';

/** A tool as a server lists it. */
export interface McpTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; title?: string };
}

/** A resource as a server lists it (resources/list): something the model can read by its URI. */
export interface McpResource {
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
}

/** A parameterised resource (resources/templates/list): the model fills the {placeholders} to get a URI. */
export interface McpResourceTemplate {
  uriTemplate: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
}

/** A prompt as a server lists it (prompts/list); quail offers it as the slash command /<server>:<prompt>. */
export interface McpPrompt {
  name: string;
  title?: string;
  description?: string;
  arguments?: { name: string; description?: string; required?: boolean }[];
}

/** What a server's initialize reply says it offers; only whether each key is present matters. */
type Capabilities = Record<string, unknown>;

/** The most items quail keeps from one list (tools, resources, templates, prompts), however many pages it takes. */
const LIST_CAP = 500;

/**
 * The most pages quail asks for in one list. Each page has its own request timeout but nothing bounded their number:
 * a server answering empty pages with a fresh nextCursor each time kept its start (and every session waiting on it)
 * going forever.
 */
export const PAGE_CAP = 50;

/** How long a resource read, a live resource list or a prompt fetch may take. */
const READ_TIMEOUT_MS = 30_000;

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
    /** Base64 bytes of an image part. */
    data?: string;
    uri?: string;
    name?: string;
  }[];
  structuredContent?: unknown;
  isError?: boolean;
}

/** One item of a resources/read reply: text, or base64 bytes. */
interface ResourceContents {
  uri?: string;
  mimeType?: string;
  text?: string;
  blob?: string;
}

/** One message of a prompts/get reply; servers send one content object, a few send an array. */
interface PromptMessage {
  role?: string;
  content?: PromptContent | PromptContent[];
}

interface PromptContent {
  type?: string;
  text?: string;
  resource?: ResourceContents;
}

/**
 * A minimal MCP client for one server over JSON-RPC 2.0, on whichever transport the config names (`command` for
 * stdio, `url` for streamable HTTP): initialize, then whichever of tools, resources and prompts the server declares.
 */
export class McpClient {
  private transport: McpTransport;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  serverInfo?: { name?: string; version?: string };
  /** The capabilities from the initialize reply; undefined when the server sent none. */
  capabilities?: Capabilities;
  tools: McpTool[] = [];
  resources: McpResource[] = [];
  resourceTemplates: McpResourceTemplate[] = [];
  prompts: McpPrompt[] = [];
  /** One line per list that failed at start (the server still started), for /mcp and the startup notices. */
  warnings: string[] = [];
  /** What the owner can change so that a tool that failed works, for /mcp and the doctor (McpTransport.adviceOn). */
  advice?: string;
  error?: string;

  constructor(
    readonly name: string,
    private readonly cfg: McpServerConfig,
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
    this.transport = cfg.url ? new HttpTransport(cfg, events) : new StdioTransport(cfg, events, name);
  }

  get alive() {
    if (this.error) return false;
    return this.transport.alive;
  }

  /** Whether the server declared resources at start, so the model is offered list_resources and read_resource. */
  get hasResources(): boolean {
    return this.capabilities?.resources !== undefined;
  }

  /** Whether the server declared prompts at start, so they become slash commands. */
  get hasPrompts(): boolean {
    return this.capabilities?.prompts !== undefined;
  }

  /**
   * Start the server, run the handshake and list what it declares (up to 500 of each, following pages). Tools are
   * listed when the server declares them, or declares no capabilities at all (sloppy servers); a failure there fails
   * the start. Resources and prompts are extras: a failed list stays empty and leaves a line in `warnings`.
   */
  async start(timeoutMs = HANDSHAKE_TIMEOUT_MS): Promise<void> {
    this.transport.connect();
    try {
      await this.handshake(timeoutMs, true);
      this.warnings = [];
      this.tools = !this.capabilities || this.capabilities.tools !== undefined ? await this.listTools(timeoutMs) : [];
    } catch (e) {
      throw this.withoutKey(e);
    }
    if (this.hasResources) {
      this.resources = await this.listOrWarn('resources', () => this.listResources(timeoutMs));
      this.resourceTemplates = await this.listOrWarn('resource templates', () => this.listTemplates(timeoutMs));
    }
    if (this.hasPrompts) this.prompts = await this.listOrWarn('prompts', () => this.listPrompts(timeoutMs));
  }

  /**
   * An error of the start as it is shown: a server's own (the kind with a code) may repeat its address, which can hold
   * a key. quail's own errors stay as they are, since they name the server, and its name is often in the address too.
   */
  private withoutKey(e: unknown): Error {
    const error = e as RpcError;
    if (this.cfg.url && 'code' in error) error.message = withoutOwnKey(error.message, this.cfg.url, true);
    return error;
  }

  private listTools(timeoutMs: number) {
    return this.listAll<McpTool>('tools/list', 'tools', timeoutMs);
  }

  private async listResources(timeoutMs: number, signal?: AbortSignal) {
    const all = await this.listAll<McpResource>('resources/list', 'resources', timeoutMs, signal);
    return all.filter((r) => typeof r?.uri === 'string').map((r) => ({ ...r, name: r.name ?? r.uri }));
  }

  /**
   * The resource templates. Templates are optional: many servers that declare resources answer this list with
   * method-not-found, which means they have none, not that something broke.
   */
  private async listTemplates(timeoutMs: number, signal?: AbortSignal) {
    let all: McpResourceTemplate[];
    try {
      all = await this.listAll<McpResourceTemplate>('resources/templates/list', 'resourceTemplates', timeoutMs, signal);
    } catch (e) {
      if ((e as RpcError).code === METHOD_NOT_FOUND) return [];
      throw e;
    }
    return all.filter((t) => typeof t?.uriTemplate === 'string').map((t) => ({ ...t, name: t.name ?? t.uriTemplate }));
  }

  private async listPrompts(timeoutMs: number) {
    const all = await this.listAll<McpPrompt>('prompts/list', 'prompts', timeoutMs);
    return all.filter((p) => typeof p?.name === 'string');
  }

  /**
   * Every item of a paginated list (`key` names the array in each page), up to LIST_CAP items or PAGE_CAP pages; a
   * list cut at the page cap leaves a warning.
   */
  private async listAll<T>(method: string, key: string, timeoutMs: number, signal?: AbortSignal): Promise<T[]> {
    const out: T[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      if (++pages > PAGE_CAP) {
        this.warnings.push(
          `MCP server "${this.name}": ${method} went on past ${PAGE_CAP} pages; quail kept the first ${PAGE_CAP}.`,
        );
        break;
      }
      const page = ((await this.request(method, cursor ? { cursor } : {}, timeoutMs, signal)) ?? {}) as Record<
        string,
        unknown
      >;
      const items = page[key];
      if (Array.isArray(items)) out.push(...(items as T[]));
      cursor = typeof page.nextCursor === 'string' && page.nextCursor ? page.nextCursor : undefined;
    } while (cursor && out.length < LIST_CAP);
    return out.slice(0, LIST_CAP);
  }

  /** A list the server may fail without failing its start: empty, with a one-line warning saying why. */
  private async listOrWarn<T>(what: string, list: () => Promise<T[]>): Promise<T[]> {
    try {
      return await list();
    } catch (e) {
      const why = this.withoutKey(e).message.replace(/\s+/g, ' ').trim();
      this.warnings.push(`MCP server "${this.name}": couldn't list its ${what} (${why}); they won't be offered.`);
      return [];
    }
  }

  /**
   * The server's resources and templates as they are now, for list_resources. A failed list keeps what start (or the
   * last good list) found and says why in `error`.
   */
  async listResourcesLive(
    signal?: AbortSignal,
  ): Promise<{ resources: McpResource[]; templates: McpResourceTemplate[]; error?: string }> {
    const cached = () => ({ resources: this.resources, templates: this.resourceTemplates });
    if (!this.alive) return { ...cached(), error: `not running${this.error ? ` (${this.error})` : ''}` };
    let error: string | undefined;
    try {
      this.resources = await this.listResources(READ_TIMEOUT_MS, signal);
    } catch (e) {
      if ((e as Error).name === 'AbortError') throw e;
      error = (e as Error).message;
    }
    // A failed template list keeps the last templates and doesn't mark the resources' refresh as failed.
    try {
      this.resourceTemplates = await this.listTemplates(READ_TIMEOUT_MS, signal);
    } catch (e) {
      if ((e as Error).name === 'AbortError') throw e;
    }
    return error ? { ...cached(), error } : cached();
  }

  /**
   * Read one resource for the model: each text part as it is (wrapped in its URI when there are several), binary
   * parts named with their size. A server that is down or refuses answers with an error result; an interrupt throws.
   */
  async readResource(uri: string, signal?: AbortSignal): Promise<ToolResult> {
    if (!this.alive) return this.downResult();
    try {
      const r = (await this.request('resources/read', { uri }, READ_TIMEOUT_MS, signal)) as {
        contents?: ResourceContents[];
      };
      return resourceResult(uri, r?.contents ?? []);
    } catch (e) {
      if ((e as Error).name === 'AbortError') throw e;
      return {
        output: `MCP server "${this.name}" couldn't read ${uri}: ${(e as Error).message}`,
        isError: true,
        summary: 'read failed',
      };
    }
  }

  /**
   * A prompt's text, for the turn a /<server>:<prompt> command sends: its messages in order, separated by blank
   * lines. When the server scripted both sides of an exchange each message starts with its role, so the model reads
   * who said what; a prompt of only user messages reads as the user's own words. Rejects with the server's error.
   */
  async getPrompt(name: string, args: Record<string, string>, signal?: AbortSignal): Promise<string> {
    if (!this.alive) throw new Error(this.downResult().output);
    const r = (await this.request('prompts/get', { name, arguments: args }, READ_TIMEOUT_MS, signal)) as {
      messages?: PromptMessage[];
    };
    return promptText(r?.messages ?? []);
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
    )) as { serverInfo?: { name?: string; version?: string }; capabilities?: unknown };
    this.serverInfo = init?.serverInfo;
    this.capabilities =
      init?.capabilities && typeof init.capabilities === 'object' ? (init.capabilities as Capabilities) : undefined;
    this.transport.initialized();
    this.notify('notifications/initialized');
  }

  /**
   * Call one of the server's tools; a server that is down answers with an error result rather than throwing. Advice on
   * a failure goes to the owner alone: the model would only try to follow it.
   */
  async callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs = 120_000,
    images?: CallImageOptions,
  ): Promise<ToolResult> {
    if (!this.alive) return this.downResult();
    const r = (await this.request('tools/call', { name, arguments: args }, timeoutMs, signal)) as CallReply | null;
    const result = await callResult(name, r, images);
    const advice = result.isError ? this.transport.adviceOn?.(result.output) : undefined;
    if (!advice) return result;
    this.advice = advice;
    return { ...result, ownerNotice: advice };
  }

  /** The error result for a call to a server that isn't running. */
  private downResult(): ToolResult {
    return {
      output: `MCP server "${this.name}" is not running${this.error ? ` (${this.error})` : ''}.`,
      isError: true,
      summary: 'server down',
    };
  }

  /**
   * Stop the server. Every request still waiting fails now, with `why` when given, rather than hanging until its own
   * timeout. With `why`, later calls get the not-running result naming it; without, the transport's own reason
   * (an exit code, a closed connection) fills `error` when it arrives.
   */
  stop(why?: string) {
    if (why) this.error ??= why;
    const reason = `MCP server "${this.name}" was stopped${why ? `: ${why}` : ''}.`;
    const waiting = [...this.pending.values()];
    this.pending.clear();
    for (const p of waiting) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
    }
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
    if (msg.error) p.reject(rpcError(msg.error));
    else p.resolve(msg.result);
  }
}

/**
 * What `callTool` needs to keep a reply's pictures. Without a `cwd` they are only named. `seesImages` is asked for
 * lazily, so a call with no picture in its reply never pays for the check.
 */
export interface CallImageOptions {
  cwd?: string;
  seesImages?: boolean | (() => Promise<boolean>);
}

/** Only these go to the model: backends differ on webp and gif, so those are saved and shown but not sent. */
const MODEL_IMAGE_MIMES: ShownImage['mime'][] = ['image/png', 'image/jpeg'];

/** Base64 with its whitespace already stripped. Stripping first keeps the test linear: no pattern backtracks. */
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** Saves one image part under the session folder; the line for the output, and the picture when it was kept. */
function keepImagePart(data: string | undefined, cwd: string): { line: string; shown?: ShownImage; bytes?: Buffer } {
  const clean = data?.replace(/\s+/g, '');
  if (!clean || !BASE64.test(clean) || clean.length % 4 === 1) return { line: '[image omitted: bad base64]' };
  // Judged by length so an oversized part is never decoded.
  if (Math.floor((clean.length * 3) / 4) > MAX_TOOL_IMAGE_BYTES)
    return { line: '[image omitted: the image is over 20 MB; the most quail keeps is 20 MB.]' };
  const bytes = Buffer.from(clean, 'base64');
  try {
    const shown = saveToolImage(cwd, bytes);
    return { line: `Image saved to ${relative(cwd, shown.path)}`, shown, bytes };
  } catch (e) {
    return { line: `[image omitted: ${e instanceof Error ? e.message : String(e)}]` };
  }
}

/**
 * The longest reply text parsed in the hope that it is rows: a card shows 200 of them, and a larger blob is not worth
 * a second parse of what the model already reads as text.
 */
const MAX_TABLE_JSON = 2_000_000;

/** The reply's text parts as JSON, or undefined when they are not, as a whole, an object or array within the limit. */
function jsonText(r: CallReply): unknown {
  const text = (r.content ?? []).flatMap((c) => (c.type === 'text' ? [c.text ?? ''] : [])).join('\n');
  if (text.length > MAX_TABLE_JSON || !/^\s*[[{]/.test(text)) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * The table card for a reply that is rows, titled by the tool. Structured content is read first; when it makes no
 * table (it is not rows, or null) the text is tried. A failed call has no card.
 */
function replyTable(tool: string, r: CallReply): TableCard | undefined {
  if (r.isError) return undefined;
  const card = tableFromJson(r.structuredContent) ?? tableFromJson(jsonText(r));
  const title = plainLabel(tool, CARD_MAX_TITLE);
  return card && title ? { ...card, title } : card;
}

/**
 * A tools/call reply as a tool result: text parts joined, other content named, structured content as a fallback. A
 * server may answer a call that has nothing to say with a null result.
 */
async function callResult(
  tool: string,
  reply: CallReply | null | undefined,
  o?: CallImageOptions,
): Promise<ToolResult> {
  const r = reply ?? {};
  const shownImages: ShownImage[] = [];
  const toModel: string[] = [];
  const saveable = !r.isError && (r.content ?? []).some((c) => c.type === 'image') && o?.cwd !== undefined;
  const sees = saveable ? (typeof o?.seesImages === 'function' ? await o.seesImages() : !!o?.seesImages) : false;
  const parts = (r.content ?? []).map((c) => {
    // A failed call keeps no pictures: toolrunner drops shownImages on an error, which would leave orphan files.
    if (c.type === 'image' && o?.cwd !== undefined && !r.isError) {
      const kept = keepImagePart(c.data, o.cwd);
      if (!kept.shown || !kept.bytes) return kept.line;
      shownImages.push(kept.shown);
      if (!MODEL_IMAGE_MIMES.includes(kept.shown.mime)) return `${kept.line}, but the model can't see it.`;
      if (!sees) return `${kept.line}, but the model can't see it.`;
      toModel.push(uprightPhoto(kept.bytes).toString('base64'));
      return kept.line;
    }
    if (c.type === 'text') return c.text ?? '';
    if (c.type === 'resource') return c.resource?.text ?? `[resource ${c.resource?.uri ?? ''}]`;
    if (c.type === 'resource_link') return `[${c.name ?? 'resource'}: ${c.uri ?? ''}]`;
    return `[${c.type}${c.mimeType ? ` ${c.mimeType}` : ''} omitted]`;
  });
  let output = parts.join('\n').trim();
  if (!output && r.structuredContent !== undefined) output = JSON.stringify(r.structuredContent, null, 2);
  const first = output.split('\n')[0] ?? '';
  const card = replyTable(tool, r);
  return {
    output: output || '(no output)',
    isError: !!r.isError,
    summary: r.isError ? first.slice(0, 80) || 'error' : countOf(output.split('\n').length, 'line'),
    ...(shownImages.length ? { shownImages } : {}),
    ...(toModel.length ? { images: toModel } : {}),
    ...(card ? { card } : {}),
  };
}

/** A rejection carrying the JSON-RPC error code, so a caller can tell method-not-found from a failure. */
type RpcError = Error & { code?: number };

/** JSON-RPC's code for a method the server doesn't have. */
const METHOD_NOT_FOUND = -32601;

function rpcError(e: { message?: string; code?: number }): RpcError {
  return Object.assign(new Error(e.message ?? `error ${e.code}`), { code: e.code });
}

/** A resources/read reply as a tool result. */
function resourceResult(uri: string, contents: ResourceContents[]): ToolResult {
  const parts = contents.map((c) => ({ uri: c.uri ?? uri, body: contentsText(c) }));
  const output =
    parts.length === 1
      ? parts[0].body
      : parts.map((p) => `<resource uri="${p.uri}">\n${p.body}\n</resource>`).join('\n');
  if (!output.trim()) return { output: '(empty resource)', isError: false, summary: 'empty' };
  const binary = contents.every((c) => c.text === undefined);
  return { output, isError: false, summary: binary ? 'binary' : countOf(output.split('\n').length, 'line') };
}

/** One part of a resource: its text, or a note naming binary content and its size. */
function contentsText(c: ResourceContents): string {
  if (typeof c.text === 'string') return c.text;
  const bytes = typeof c.blob === 'string' ? Buffer.byteLength(c.blob, 'base64') : 0;
  return `[binary${c.mimeType ? ` ${c.mimeType}` : ''}, ${bytes} bytes omitted]`;
}

/** A prompts/get reply's messages as one text (see McpClient.getPrompt). */
function promptText(messages: PromptMessage[]): string {
  const bothRoles = new Set(messages.map((m) => m.role ?? 'user')).size > 1;
  return messages
    .map((m) => {
      const contents = Array.isArray(m.content) ? m.content : m.content ? [m.content] : [];
      const body = contents.map(promptContentText).join('\n');
      const role = m.role ?? 'user';
      return bothRoles ? `${role[0].toUpperCase()}${role.slice(1)}: ${body}` : body;
    })
    .join('\n\n');
}

/** Text content as it is, an embedded resource's text in its URI, anything else named. */
function promptContentText(c: PromptContent): string {
  if (c.type === 'text') return c.text ?? '';
  if (c.type === 'resource' && typeof c.resource?.text === 'string')
    return `<resource uri="${c.resource.uri ?? ''}">\n${c.resource.text}\n</resource>`;
  return `[${c.type ?? 'content'} omitted]`;
}

/** The error an interrupted request rejects with; the agent loop recognises the AbortError name. */
function interrupted(): Error {
  return Object.assign(new Error('Interrupted'), { name: 'AbortError' });
}
