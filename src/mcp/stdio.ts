import { type CommandGroup, type GuardedProcess, spawnGuarded } from '../sandbox';
import { childEnv, expandEnvRefs, missingEnvRefs, serverEnv } from '../util/childenv';
import { startProblem } from '../util/program';
import type { McpServerConfig, McpTransport, OutgoingMessage, TransportEvents } from './transport';

/** MCP over a child process's stdin and stdout: one JSON message per line. */
export class StdioTransport implements McpTransport {
  private child?: GuardedProcess['child'];
  private group?: CommandGroup;
  private buf = '';
  /** The last of the server's stderr, for the reason it exited. */
  private stderr = '';

  constructor(
    private cfg: McpServerConfig,
    private events: TransportEvents,
  ) {}

  get alive() {
    return !!this.child && this.child.exitCode === null;
  }

  /**
   * Start the server in its own process group, so stop() can reach the whole group. Wrappers such as npx, uvx or a
   * shell script start the real server as their child; signalling only the wrapper may leave that server running, and
   * signalling both at once tells it twice when the wrapper passes the signal on. The child is not unref'd: quail still
   * waits on it like any other child. When quail is gone without having stopped it, its guard does (spawnGuarded).
   */
  connect() {
    const { command = '', args = [], cwd } = this.cfg;
    const env = this.environment();
    const problem = startProblem(command, env.PATH, cwd);
    if (problem) return this.couldNotStart(problem);
    const { child, group } = spawnGuarded(command, args, { cwd, env, stdin: 'pipe', leaderFirst: true });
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
      this.events.onClosed(
        `exited${code !== null ? ` with code ${code}` : ''}${this.stderr.trim() ? `: ${this.stderr.trim().split('\n').at(-1)}` : ''}${this.unsetNote()}`,
      );
    });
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

  initialized() {}

  send(body: OutgoingMessage) {
    this.child?.stdin?.write(JSON.stringify(body) + '\n');
  }

  /**
   * End stdin, then SIGTERM the command and, once it has ended, what is left of its process group; each gets
   * KILL_GRACE_MS before SIGKILL. That way a server behind a wrapper gets one SIGTERM, from the wrapper or from quail.
   * Only the first stop signals, and only while the group is the server's own (CommandGroup).
   */
  stop() {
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
