import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { type CommandGroup, type GuardedProcess, spawnGuarded } from '../sandbox';
import { childEnv, expandEnvRefs, missingEnvRefs, serverEnv } from '../util/childenv';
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
   * Start the server in its own process group, so stop() can signal the whole group. Wrappers such as npx, uvx or a
   * shell script start the real server as their child; signalling only the wrapper leaves that server running. The
   * child is not unref'd: quail still waits on it like any other child. When quail is gone without having stopped it,
   * its guard does (spawnGuarded).
   */
  connect() {
    const { command = '', args = [], cwd } = this.cfg;
    const env = this.environment();
    const problem = startProblem(command, env.PATH, cwd);
    if (problem) return this.couldNotStart(problem);
    const { child, group, onEnded } = spawnGuarded(command, args, { cwd, env, stdin: 'pipe' });
    this.child = child;
    this.group = group;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d: string) => this.onData(d));
    child.stderr.on('data', (d: Buffer) => (this.stderr = (this.stderr + d.toString()).slice(-4000)));
    child.stdin?.on('error', () => {});
    child.on('error', (e) => this.couldNotStart(e.message));
    child.on('exit', (code) =>
      this.events.onClosed(
        `exited${code !== null ? ` with code ${code}` : ''}${this.stderr.trim() ? `: ${this.stderr.trim().split('\n').at(-1)}` : ''}${this.unsetNote()}`,
      ),
    );
    // Its guard goes with it, unless it left a process behind, which stop() ends.
    onEnded(() => group?.alive());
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
   * End stdin, then SIGTERM the server's whole process group, and SIGKILL the group after KILL_GRACE_MS. The group is
   * killed even if the wrapper has already exited: the real server may still be running and ignore SIGTERM. Only the
   * first stop signals, and only while the group is the server's own (CommandGroup).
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

/**
 * Why a server can't be started, looked up as the shell that starts it will: that shell is quail's own doing, so its
 * words for a missing program would only puzzle. Undefined when the command names a program that may be run.
 */
function startProblem(command: string, path = '/usr/bin:/bin', cwd = '.'): string | undefined {
  if (!isKind(cwd, 'isDirectory')) return `its folder ${cwd} does not exist`;
  const names = command.includes('/') ? [command] : path.split(delimiter).map((dir) => join(dir || '.', command));
  const files = names.map((name) => resolve(cwd, name)).filter((name) => isKind(name, 'isFile'));
  if (!files.length) return 'command not found';
  if (files.some(mayRun)) return undefined;
  return `${files[0]} is not executable. Run chmod +x on it, or correct the server's command.`;
}

function isKind(path: string, kind: 'isFile' | 'isDirectory'): boolean {
  try {
    return statSync(path)[kind]();
  } catch {
    return false;
  }
}

function mayRun(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
