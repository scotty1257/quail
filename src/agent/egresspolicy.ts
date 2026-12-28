import { join } from 'node:path';
import type { Message } from 'ollama';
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
  /** The message a turn is starting with, until it is in the conversation: what it attaches counts already. */
  readonly arriving?: Message;
  readonly egress: EgressGuard;
  readonly viewer3d?: Viewer3d;
}

/**
 * The egress guard's rules for one session: what taint a call is judged under, whether commands that run code may
 * still run unasked after a taint (offline, in the sandbox: canRunOffline), and how checks run then. Security-sensitive
 * like egress.ts: where the sandbox can't cut a command off from the network, it asks or skips, never runs online.
 */
export class EgressPolicy {
  constructor(private s: EgressHost) {}

  /**
   * What a call is judged under: the conversation's taint, or else what this call reads itself (`curl -d @../x`). For a
   * call that sends to one site only, the signed-in pages of that site are left out.
   */
  callEgress(t: ToolDef, args: Record<string, unknown>): string | undefined {
    if (!this.guardOn()) return undefined;
    return this.egressTaint(t.sendsTo?.(args)) ?? callTaint(t.name, args, this.taintContext(t));
  }

  /**
   * The site a browser call has to stay on: it went ahead without the guard's question (`taint` is what the call was
   * judged under), as it goes on in the only site whose signed-in pages the conversation read.
   */
  staysOn(taint: string | undefined): string | undefined {
    return this.guardOn() && taint === undefined ? this.s.egress.onlySite : undefined;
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

  /** How a command that runs unasked is cut off from the network once the conversation is tainted (`taint`). */
  offline(taint = this.guardOn() ? this.egressTaint() : undefined): Offline | undefined {
    return taint ? { note: offlineNote(taint), localPorts: localServicePorts(this.s.config) } : undefined;
  }

  /** The egress guard is on (`[permissions] askNetworkAfterSecrets`). */
  guardOn(): boolean {
    return this.s.config.permissions.askNetworkAfterSecrets !== false;
  }

  /**
   * The sandbox can run a command with the network off here: on, available, and in a real project folder. Then a
   * command that runs code may run unasked after a taint (see approvalFor); without it, every such command asks.
   */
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

  /**
   * What tainted this conversation, when the egress guard is on; scans the messages it hasn't looked at yet first. For
   * a call that sends to one site only (`to`), the taint beside what was read there.
   */
  egressTaint(to: string | true = true): string | undefined {
    if (this.s.config.permissions.askNetworkAfterSecrets === false) return undefined;
    const { messages } = this.s.conversation.view;
    const { arriving } = this.s;
    this.s.egress.scan(arriving ? [...messages, arriving] : messages, this.s.cwd);
    return this.s.egress.taintBeside(to);
  }
}
