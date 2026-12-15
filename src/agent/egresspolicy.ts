import { join } from 'node:path';
import type { Message } from 'ollama';
import { detectBuild, detectTest } from '../checks';
import type { Config } from '../config';
import type { Viewer3d } from '../model3d/viewer';
import { canSandbox, type Offline, sandboxRootProblem } from '../sandbox';
import type { Settings } from '../settings';
import { scratchRoot } from '../tools/output';
import type { ToolDef } from '../tools/registry';
import { callTaint, type EgressGuard, localServicePorts, offlineNote, type TaintContext } from './egress';

/** What the egress policy reads from its session, live: config and settings change on reload. */
export interface EgressHost {
  readonly id: string;
  readonly config: Config;
  readonly cwd: string;
  readonly settings: Settings;
  readonly conversation: { readonly view: { readonly messages: readonly Message[] } };
  readonly egress: EgressGuard;
  readonly viewer3d?: Viewer3d;
}

/**
 * The egress guard's rules for one session: what taint a call is judged under, which project commands may still run
 * after a taint (offline, in the sandbox), and how checks run then. Security-sensitive like egress.ts: where the
 * sandbox can't cut a command off from the network, it asks or skips, never runs online.
 */
export class EgressPolicy {
  constructor(private s: EgressHost) {}

  /** What a call is judged under: the conversation's taint, or else what this call reads itself (`curl -d @../x`). */
  callEgress(t: ToolDef, args: Record<string, unknown>): string | undefined {
    if (!this.guardOn()) return undefined;
    return this.egressTaint() ?? callTaint(t.name, args, this.taintContext(t));
  }

  /**
   * Where callTaint looks: the project, this session's own scratch folder, the tool, the files it wrote, and the 3D
   * part open in the conversation's viewer.
   */
  taintContext(tool: ToolDef): TaintContext {
    return {
      cwd: this.s.cwd,
      scratch: join(scratchRoot(), this.s.id),
      tool,
      owns: this.s.egress.owns,
      viewer3d: this.s.viewer3d,
    };
  }

  /**
   * The project's test and build commands (configured or detected), which keep running unasked after a taint
   * because the sandbox runs them with the network off. None where it can't: they ask like any other script.
   */
  egressExempt(): string[] {
    if (!this.canRunOffline()) return [];
    const { afterEdit, verify } = this.s.settings.checks;
    const found = [afterEdit, verify, detectBuild(this.s.cwd), detectTest(this.s.cwd)];
    // The detected npm test runs with --silent; the model usually types it without.
    if (found.includes('npm test --silent')) found.push('npm test', 'npm run test');
    return found.filter((c): c is string => !!c).map((c) => c.trim());
  }

  /** How a command that runs unasked is cut off from the network once the conversation is tainted (`taint`). */
  offline(taint = this.guardOn() ? this.egressTaint() : undefined): Offline | undefined {
    return taint ? { note: offlineNote(taint), localPorts: localServicePorts(this.s.config) } : undefined;
  }

  /** The egress guard is on (`[permissions] askNetworkAfterSecrets`). */
  guardOn(): boolean {
    return this.s.config.permissions.askNetworkAfterSecrets !== false;
  }

  /** The sandbox can run a command with the network off here: on, available, and in a real project folder. */
  canRunOffline(): boolean {
    return this.s.config.sandbox && canSandbox && !sandboxRootProblem(this.s.cwd);
  }

  /**
   * How a configured or detected check runs. Before a taint, as before (`sandboxed`). After one it runs in the
   * sandbox with the network off, in every mode, since the code it runs may have been edited to send the secret; where
   * the sandbox can't do that it is skipped, never run online.
   */
  checkRun(command: string, sandboxed: boolean): { sandbox: boolean; offline?: Offline; skip?: string } {
    const offline = this.offline();
    if (!offline) return { sandbox: sandboxed };
    if (this.canRunOffline()) return { sandbox: true, offline };
    return {
      sandbox: false,
      skip: `Skipped the check \`${command}\`: this conversation ${this.egressTaint()}, and the sandbox can't cut the check off from the network here. Run it yourself, start over with /clear, or set [permissions] askNetworkAfterSecrets = false.`,
    };
  }

  /** What tainted this conversation, when the egress guard is on; scans messages added since the last look first. */
  egressTaint(): string | undefined {
    if (this.s.config.permissions.askNetworkAfterSecrets === false) return undefined;
    this.s.egress.scan(this.s.conversation.view.messages, this.s.cwd);
    return this.s.egress.taint;
  }
}
