import { join } from 'node:path';
import type { Message } from 'ollama';
import type { Config } from '../config';
import type { Viewer3d } from '../model3d/viewer';
import { canSandbox, type Offline, sandboxRootProblem } from '../sandbox';
import type { Settings } from '../settings';
import { SCREEN_PICTURE } from '../tools/classify';
import { scratchRoot } from '../tools/output';
import type { ToolDef } from '../tools/registry';
import {
  callReads,
  type Egress,
  type EgressGuard,
  localServicePorts,
  offlineNote,
  sendsOut,
  type TaintContext,
} from './egress';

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
  /** Nobody is there to answer (SessionInit.unattended). */
  readonly unattended?: boolean;
}

/**
 * The egress guard's rules for one session: what a call is judged under, whether commands that run code may still run
 * unasked after a secret was read (offline, in the sandbox: canRunOffline), and how checks run then. Security-sensitive
 * like egress.ts: where the sandbox can't cut a command off from the network, it asks or skips, never runs online.
 */
export class EgressPolicy {
  constructor(private s: EgressHost) {}

  /**
   * What a call is judged under: the secret the conversation read, or else what this call reads itself
   * (`curl -d @../x`). An ordinary file outside the project counts for the call that reads it and no other. So does a
   * picture of the screen, but only for a call that can send it out: any other runs as it would have, with the network
   * on in the sandbox, since quail doesn't know that `screencapture` works there without it.
   */
  callEgress(t: ToolDef, args: Record<string, unknown>): Egress | undefined {
    if (!this.guardOn()) return undefined;
    const known = this.egressTaint();
    if (known) return { read: known };
    const { secret, outside } = callReads(t.name, args, this.taintContext(t));
    if (secret) return { read: secret };
    if (outside === SCREEN_PICTURE && !sendsOut(t, args, 'exec')) return undefined;
    return outside ? { read: outside, thisCall: true } : undefined;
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
   * How a command that runs unasked is cut off from the network: under what it was judged by (callEgress), or once the
   * conversation has read a secret.
   */
  offline(egress = this.conversationEgress()): Offline | undefined {
    return egress ? { note: offlineNote(egress), localPorts: localServicePorts(this.s.config) } : undefined;
  }

  private conversationEgress(): Egress | undefined {
    const read = this.egressTaint();
    return read ? { read } : undefined;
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
   * The secret that tainted this conversation, when the egress guard is on. With nobody there to ask, an ordinary file
   * outside the project counts too.
   */
  egressTaint(): string | undefined {
    const read = this.anyRead();
    return this.s.unattended ? read : read && this.s.egress.taint;
  }

  /**
   * What the conversation read that keeps it from a model elsewhere its owner didn't choose (Session.sendsOutTo), when
   * the egress guard is on: a secret, or else an ordinary file outside the project. Scans the messages it hasn't looked
   * at yet first.
   */
  anyRead(): string | undefined {
    if (!this.guardOn()) return undefined;
    this.scan();
    return this.s.egress.anyRead;
  }

  /**
   * Whether the guard has noted anything that this conversation read, a secret or an ordinary file outside the project,
   * or may yet: an output that is still being judged counts. Also when its questions are turned off, which says nothing
   * about what was read (isShareable).
   */
  hasRead(): boolean {
    this.scan();
    return this.s.egress.toSave !== '';
  }

  private scan(): void {
    const { messages } = this.s.conversation.view;
    const { arriving } = this.s;
    this.s.egress.scan(arriving ? [...messages, arriving] : messages, this.s.cwd);
  }
}
