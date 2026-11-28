import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import type { McpServerConfig, McpTransport, OutgoingMessage, TransportEvents } from './transport';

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

  connect() {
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
    child.on('error', (e) => this.events.onClosed(`could not start \`${this.cfg.command}\`: ${e.message}`));
    child.on('exit', (code) =>
      this.events.onClosed(
        `exited${code !== null ? ` with code ${code}` : ''}${this.stderr.trim() ? `: ${this.stderr.trim().split('\n').at(-1)}` : ''}`,
      ),
    );
  }

  initialized() {}

  send(body: OutgoingMessage) {
    this.child?.stdin.write(JSON.stringify(body) + '\n');
  }

  stop() {
    try {
      this.child?.stdin.end();
      this.child?.kill();
    } catch {}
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
