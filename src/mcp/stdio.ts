import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { childEnv, expandEnvRefs, missingEnvRefs, serverEnv } from '../util/childenv';
import type { McpServerConfig, McpTransport, OutgoingMessage, TransportEvents } from './transport';

/**
 * How long a stopped server gets to exit after SIGTERM before its group gets SIGKILL. Matches the grace period
 * for shell commands in src/sandbox.ts.
 */
const KILL_GRACE_MS = 1000;

/** MCP over a child process's stdin and stdout: one JSON message per line. */
export class StdioTransport implements McpTransport {
  private child?: ChildProcessWithoutNullStreams;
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
   * Start the server in its own process group (`detached`), so stop() can signal the whole group. Wrappers such as
   * npx, uvx or a shell script start the real server as their child; signalling only the wrapper leaves that server
   * running. The child is not unref'd: quail still waits on it like any other child.
   */
  connect() {
    const child = spawn(this.cfg.command!, this.cfg.args ?? [], {
      cwd: this.cfg.cwd,
      env: this.environment(),
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    });
    this.child = child;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d: string) => this.onData(d));
    child.stderr.on('data', (d: Buffer) => (this.stderr = (this.stderr + d.toString()).slice(-4000)));
    child.stdin.on('error', () => {});
    child.on('error', (e) => this.events.onClosed(`could not start \`${this.cfg.command}\`: ${e.message}`));
    child.on('exit', (code) =>
      this.events.onClosed(
        `exited${code !== null ? ` with code ${code}` : ''}${this.stderr.trim() ? `: ${this.stderr.trim().split('\n').at(-1)}` : ''}${this.unsetNote()}`,
      ),
    );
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
    this.child?.stdin.write(JSON.stringify(body) + '\n');
  }

  /**
   * End stdin, then SIGTERM the server's whole process group, and SIGKILL the group after KILL_GRACE_MS. The group is
   * killed even if the wrapper has already exited: the real server may still be running and ignore SIGTERM. The
   * timer is unref'd so it never keeps quail open.
   */
  stop() {
    const child = this.child;
    if (!child) return;
    try {
      child.stdin.end();
    } catch {}
    if (child.pid === undefined) {
      try {
        child.kill();
      } catch {}
      return;
    }
    const pgid = child.pid;
    try {
      process.kill(-pgid, 'SIGTERM');
    } catch {}
    const timer = setTimeout(() => {
      try {
        process.kill(-pgid, 'SIGKILL');
      } catch {}
    }, KILL_GRACE_MS);
    timer.unref();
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
