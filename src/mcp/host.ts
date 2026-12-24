import { type Config, readConfig } from '../config';
import { effectiveMcpServers, enabledServerRecord } from '../extensions/mcpservers';
import { configPath } from '../paths';
import type { ToolDef } from '../tools/registry';
import { type McpStatus, mcpStatus, reloadMcp, startMcp, stopMcp, stopUnusedMcp, switchMcp } from './index';
import type { McpServerConfig } from './transport';

/**
 * How long the engine waits for MCP servers before it goes on without the slow ones: for the first start, before any
 * conversation opens, and for each switch and each Restart servers. A start is bounded only per request
 * (startup_timeout, up to 600 s, and each list page), so a server that never finishes would otherwise hold every new
 * conversation and every restart. 30 s covers an `npx -y` download on a first run; a server slower than that keeps
 * starting in the background, shows as `starting`, and its tools reach the conversations opened after it is up.
 */
export const MCP_READY_CAP_MS = 30_000;

/**
 * The MCP servers of an engine that runs them (the desktop app's), as the hub and the Extensions page's data methods
 * see them. One per process: the servers themselves are src/mcp/index.ts's module state.
 */
export interface McpHost {
  /**
   * Settles once the first start, and every switch and restart asked for so far, has finished or passed the cap,
   * whether or not every server came up (a failure or a slow start shows in status()). Never rejects. The hub waits on
   * it before building a session: the tool list is part of the cached prompt prefix, so a session built before the
   * servers are up would keep a prefix without their tools.
   */
  readonly ready: Promise<void>;
  /** Each server's state now. */
  status(): McpStatus[];
  /**
   * Restart servers: re-reads config.toml and the Extensions state from disk (never the engine's in-memory config, as
   * the file may have been edited by hand) and brings the running servers in line. Reloads run one after another, each after
   * `ready`, and each waits at most the cap: a server still starting then shows as `starting`.
   */
  reload(): Promise<McpStatus[]>;
  /**
   * Starts the servers switched on since, and takes the ones switched off from the conversations opened from now on.
   * One that `inUse` (the tools of the open conversations, asked for when its turn comes) still needs goes on running;
   * stopUnused stops it. Reads the settings from disk and takes its turn as reload does.
   */
  applySwitches(inUse: () => ToolDef[]): Promise<void>;
  /** Stops the servers switched off that no tool in `inUse` needs any more: for when a conversation let go of some. */
  stopUnused(inUse: ToolDef[]): void;
  /** Stops every server. */
  stop(): void;
}

/** Whether an McpHost holds this process's servers (see mcpHostRuns). */
let hosted = false;

/**
 * Whether this process's servers belong to an McpHost, which alone may start and stop them: anything else that did
 * (the doctor) would take them from under the open conversations.
 */
export function mcpHostRuns(): boolean {
  return hosted;
}

/** Starts the servers `config` and the enabled plugins define, and returns the host that holds them. */
export function createMcpHost(config: Config, capMs = MCP_READY_CAP_MS): McpHost {
  hosted = true;
  let last = withinCap(startMcp(config), capMs);
  /** Runs `change` with the servers that are on now, after every change before it, and waits for it up to the cap. */
  const inTurn = (change: (servers: Record<string, McpServerConfig>) => Promise<unknown>): Promise<void> => {
    const run = last.then(() =>
      withinCap(change(enabledServerRecord(effectiveMcpServers(readConfig(configPath())))), capMs),
    );
    last = run.catch(() => undefined);
    return run;
  };
  return {
    get ready() {
      return last;
    },
    status: mcpStatus,
    reload: () => inTurn(reloadMcp).then(mcpStatus),
    applySwitches: (inUse) => inTurn((servers) => switchMcp(servers, inUse())),
    stopUnused: stopUnusedMcp,
    stop: () => {
      hosted = false;
      stopMcp();
    },
  };
}

/** Settles when `work` does or after `ms`, whichever is first; never rejects. `work` keeps running either way. */
function withinCap(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const cap = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
    timer.unref();
  });
  const done = work.then(
    () => undefined,
    () => undefined,
  );
  return Promise.race([done, cap]).finally(() => clearTimeout(timer));
}
