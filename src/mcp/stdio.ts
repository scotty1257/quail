import { resolve } from 'node:path';
import {
  CANT_DISCLAIM,
  type CommandGroup,
  canSandbox,
  type GuardedProcess,
  hasLauncher,
  isClosedToServers,
  mcpProfile,
  spawnGuarded,
} from '../sandbox';
import { childEnv, expandEnvRefs, missingEnvRefs, serverEnv } from '../util/childenv';
import { tildify } from '../util/format';
import { startProblem } from '../util/program';
import type { McpServerConfig, McpTransport, OutgoingMessage, TransportEvents } from './transport';

/** Whether a server runs without quail's permissions. Only the very word gives it them: a typo doesn't. */
const hasOwnPermissions = (cfg: McpServerConfig) => canSandbox && cfg.permissions !== 'quail';

/** Whether a server runs in the sandbox for MCP servers. Only `false` lifts it: a typo doesn't. */
const isSandboxed = (cfg: McpServerConfig) => canSandbox && cfg.sandbox !== false;

/**
 * What a tool says when its browser can't run in the sandbox. Most such servers start it at the first call, long after
 * the handshake. Chrome itself comes up there and only its pages die, so the error is rarely about a sandbox: these are
 * the ones that Playwright and Puppeteer gave with a real Chrome in it, and macOS's to a program that wants a sandbox
 * of its own.
 */
const NO_BROWSER_ERROR = new RegExp(
  [
    ...['sandbox_apply: ', 'sandbox initialization failed', 'Failed to launch the browser'],
    ...['(?:Target|Page) crashed', 'Requesting main frame too early'],
  ].join('|'),
  'i',
);

/** MCP over a child process's stdin and stdout: one JSON message per line. */
export class StdioTransport implements McpTransport {
  private child?: GuardedProcess['child'];
  private group?: CommandGroup;
  private buf = '';
  /** The last of the server's stderr, for the reason it exited. */
  private stderr = '';
  /** Whether it has yet to show that it can run here: the handshake isn't over, and quail hasn't stopped it. */
  private isStarting = true;

  constructor(
    private cfg: McpServerConfig,
    private events: TransportEvents,
    /** The server's name in the config, for what is said about it. */
    private name = cfg.command ?? '',
  ) {}

  get alive() {
    return !!this.child && this.child.exitCode === null;
  }

  /**
   * Start the server in its own process group, so stop() can reach the whole group. Wrappers such as npx, uvx or a
   * shell script start the real server as their child; signalling only the wrapper may leave that server running, and
   * signalling both at once tells it twice when the wrapper passes the signal on. The child is not unref'd: quail still
   * waits on it like any other child. When quail is gone without having stopped it, its guard does (spawnGuarded).
   *
   * It is somebody else's program, so on a Mac it gets neither quail's permissions nor quail's files, unless its
   * config says so. Every MCP server that quail starts is started here.
   */
  connect() {
    const { command = '', args = [], cwd } = this.cfg;
    const env = this.environment();
    const problem = startProblem(command, env.PATH, cwd);
    if (problem) return this.couldNotStart(problem);
    const ownPermissions = hasOwnPermissions(this.cfg);
    if (ownPermissions && !hasLauncher()) return this.events.onClosed(this.withoutLauncher());
    const profile = isSandboxed(this.cfg) ? mcpProfile() : undefined;
    const how = { cwd, env, stdin: 'pipe', leaderFirst: true, ownPermissions, profile } as const;
    const { child, group } = spawnGuarded(command, args, how);
    this.child = child;
    this.group = group;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d: string) => this.onData(d));
    child.stderr.on('data', (d: Buffer) => (this.stderr = (this.stderr + d.toString()).slice(-4000)));
    child.stdin?.on('error', () => {});
    child.on('error', (e) => this.couldNotStart(e.message));
    child.on('exit', (code) => {
      // A wrapper that ends may leave the real server running, which nothing can talk to now. Its guard goes too.
      group?.stop();
      this.events.onClosed(this.whyItEnded(code));
    });
  }

  /** Why the server is gone, with what to change in its config where that may be the reason. */
  private whyItEnded(code: number | null): string {
    const lastLine = this.stderr.trim().split('\n').at(-1) ?? '';
    const why = `exited${code !== null ? ` with code ${code}` : ''}${lastLine ? `: ${lastLine}` : ''}${this.unsetNote()}`;
    if (!this.isStarting) return why;
    // Its own words too: a server may end with the same code.
    const byLauncher = code === CANT_DISCLAIM && lastLine.startsWith('quail-disclaim: ');
    if (byLauncher && hasOwnPermissions(this.cfg)) return this.withoutLauncher();
    // sandbox-exec itself could not start: a browser has nothing to do with that.
    if (!isSandboxed(this.cfg) || lastLine.startsWith('sandbox-exec: ')) return why;
    return `${why}${/[.!?]$/.test(why) ? '' : '.'} ${this.sandboxAdvice()}`;
  }

  /** What a server that can't be kept away from quail's permissions is told instead of being started. */
  private withoutLauncher(): string {
    return [
      `Quail didn't start the MCP server ${this.name}: this macOS can't keep it away from Quail's permissions.`,
      'Set permissions = "quail" for it to start it anyway.',
    ].join(' ');
  }

  /** What the sandbox may have to do with a server that ended as it started: what is closed to it, else a browser. */
  private sandboxAdvice(): string {
    const { command = '', args = [], cwd = '.' } = this.cfg;
    const paths = [command, ...args].filter((word) => word.includes('/')).map((word) => resolve(cwd, word));
    const closed = [...paths, resolve(cwd)].find(isClosedToServers);
    return closed
      ? `${tildify(closed)} is closed to MCP servers. Set sandbox = false for ${this.name} to let it in.`
      : `${this.name} stopped as it started. If it starts a browser, set sandbox = false for it.`;
  }

  /** What a tool that failed may need: a browser, which can't run in the sandbox. */
  adviceOn(error: string): string | undefined {
    if (!isSandboxed(this.cfg) || !NO_BROWSER_ERROR.test(error)) return undefined;
    return `${this.name} failed in its sandbox, where a browser can't run. If it needs one, set sandbox = false for it.`;
  }

  private couldNotStart(why: string) {
    this.events.onClosed(`could not start \`${this.cfg.command}\`: ${why}`);
  }

  /**
   * What the server runs with: a minimal environment plus its `env` table by default, or all of quail's with
   * `inheritEnv = true` (see serverEnv).
   */
  private environment(): NodeJS.ProcessEnv {
    const env = this.cfg.env ?? {};
    if (!this.cfg.inheritEnv) return serverEnv(env);
    return childEnv(Object.fromEntries(Object.entries(env).map(([k, v]) => [k, expandEnvRefs(v)])));
  }

  /** Names the `$NAME`s in the env table that weren't set, the likely reason a server that needs a token quit. */
  private unsetNote(): string {
    const missing = missingEnvRefs(Object.values(this.cfg.env ?? {}));
    if (!missing.length) return '';
    return ` (${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not set in quail's environment)`;
  }

  initialized() {
    this.isStarting = false;
  }

  send(body: OutgoingMessage) {
    this.child?.stdin?.write(JSON.stringify(body) + '\n');
  }

  /**
   * End stdin, then SIGTERM the command and, once it has ended, what is left of its process group; each gets
   * KILL_GRACE_MS before SIGKILL. That way a server behind a wrapper gets one SIGTERM, from the wrapper or from quail.
   * Only the first stop signals, and only while the group is the server's own (CommandGroup).
   */
  stop() {
    this.isStarting = false;
    try {
      this.child?.stdin?.end();
    } catch {}
    this.group?.stop();
  }

  private onData(d: string) {
    this.buf += d;
    let nl: number;
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (line) this.events.onText(line);
    }
  }
}
