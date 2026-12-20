import { type Config, loadConfig } from '../config';
import { effectiveMcpServers, enabledServerRecord } from '../extensions/mcpservers';
import { type McpStatus, mcpStatus, reloadMcp, startMcp, stopMcp } from './index';

/**
 * The MCP servers of an engine that runs them (the desktop app's), as the hub and the Extensions page's data methods
 * see them. One per process: the servers themselves are src/mcp/index.ts's module state.
 */
export interface McpHost {
  /**
   * Settles once the first start has finished, whether or not every server came up (a failure shows in status()).
   * Never rejects. The hub waits on it before building a session: the tool list is part of the cached prompt prefix,
   * so a session built before the servers are up would keep a prefix without their tools.
   */
  ready: Promise<void>;
  /** Each server's running state now. */
  status(): McpStatus[];
  /**
   * Restart servers: re-reads config.toml and the Extensions state from disk (never the engine's in-memory config,
   * which goes stale after a save) and brings the running servers in line. Reloads run one after another, so two
   * clicks can't race; the first waits for `ready`.
   */
  reload(): Promise<McpStatus[]>;
  /** Stops every server. */
  stop(): void;
}

/** Starts the servers `config` and the enabled plugins define, and returns the host that holds them. */
export function createMcpHost(config: Config): McpHost {
  const ready = startMcp(config).then(
    () => undefined,
    () => undefined,
  );
  let last: Promise<unknown> = ready;
  return {
    ready,
    status: mcpStatus,
    reload() {
      const run = last.then(async () => {
        await reloadMcp(enabledServerRecord(effectiveMcpServers(loadConfig())));
        return mcpStatus();
      });
      last = run.catch(() => undefined);
      return run;
    },
    stop: stopMcp,
  };
}
