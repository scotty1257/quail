/** What an MCP client and its transports share: the server's config, the protocol version and the transport seam. */

/** One `[mcp.servers.<name>]` table from the config. */
export interface McpServerConfig {
  /** stdio: the program to run. */
  command?: string;
  /** Streamable HTTP: the server's MCP endpoint (instead of command). */
  url?: string;
  /** Extra HTTP headers, e.g. { Authorization = "Bearer …" }. Values like "$NAME" are read from the environment. */
  headers?: Record<string, string>;
  args?: string[];
  /** stdio: variables for the server, on top of a minimal environment. Values like "$NAME" are read from quail's. */
  env?: Record<string, string>;
  /** stdio: pass quail's whole environment (every exported key and token) instead of the minimal one. Default false. */
  inheritEnv?: boolean;
  cwd?: string;
  /** false: keep it in the config but don't start it. */
  enabled?: boolean;
  /** Tools from this server run without asking (default: only those the server marks read-only). */
  trust?: boolean;
  /**
   * stdio, on a Mac: 'quail' gives the server the permissions that macOS gave quail, such as the calendar or the
   * screen. Without it the server has to be given its own.
   */
  permissions?: 'quail';
  /**
   * stdio, on a Mac: false starts the server outside the sandbox that keeps it from quail's own files and the owner's
   * mail (mcpProfile). For one that lives in a quail folder, or that starts a browser, which can't start in a sandbox.
   */
  sandbox?: boolean;
  /**
   * Seconds the server gets to answer its initialize handshake at start (default: the 10 s start-up wait). For a
   * server that downloads or loads something first, such as an `npx -y` package on its first run.
   */
  startup_timeout?: number;
}

/**
 * The longest startup_timeout, in seconds. A start holds back every new conversation (the tools are part of its
 * prefix) until the engine's cap, and a longer per-request wait only lets a stuck server hold its slot longer.
 */
export const MAX_STARTUP_TIMEOUT_S = 600;

/** The MCP revision quail speaks; HTTP sends it on every request after the handshake. */
export const PROTOCOL = '2025-06-18';

/** A JSON-RPC message on its way to the server. */
export interface OutgoingMessage {
  jsonrpc: string;
  id?: number | string;
  method?: string;
}

/** What a transport reports back to the client. */
export interface TransportEvents {
  /** Text holding one JSON-RPC message, or a batch of them. */
  onText(text: string): void;
  /** The server is gone (stdio): every pending request fails with `why`. */
  onClosed(why: string): void;
  /** One request failed (HTTP): its POST broke or the reply was an error. Ignored when nothing waits on `id`. */
  onRequestFailed(id: number, why: string): void;
  /** One request's POST is open (HTTP): `ac` closes it. False when nothing waits on `id` (a notification). */
  onRequestOpened(id: number, ac: AbortController): boolean;
  /**
   * HTTP: the server answered 404 to a request carrying its session, so it forgot the session. Run the handshake again
   * and resolve true when it worked; the transport then resends the request once.
   */
  onSessionLost(): Promise<boolean>;
}

/** How messages reach one MCP server: a child process's stdio, or streamable HTTP. */
export interface McpTransport {
  /** Whether the server can take requests right now. */
  readonly alive: boolean;
  /** Start the server (stdio) before the first message. */
  connect(): void;
  /** The initialize handshake finished. */
  initialized(): void;
  send(body: OutgoingMessage): void;
  /** What the owner can change when a tool failed with `error`, if the way quail runs the server may be the reason. */
  adviceOn?(error: string): string | undefined;
  /** Close every connection and stop the server. */
  stop(): void;
}
