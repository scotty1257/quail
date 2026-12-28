import { join } from 'node:path';
import type { Message } from 'ollama';
import { type Config, sharedKinds } from '../config';
import type { Viewer3d } from '../model3d/viewer';
import { canSandbox, type Offline, sandboxRootProblem } from '../sandbox';
import type { Settings } from '../settings';
import type { Openable } from '../tools/openable';
import { scratchRoot } from '../tools/output';
import { type ToolDef, traitsOf } from '../tools/registry';
import { callTaint, type EgressGuard, localServicePorts, offlineNote, type TaintContext } from './egress';
import { ANYWHERE, type LabelGuard, type Outgoing, privateTaint } from './labels';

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
  /** Whose words the conversation has read, and which of the owner's private data. */
  readonly labels: LabelGuard;
  /** The addresses the owner typed or a search gave. Without the list, none is known. */
  readonly openable?: Openable;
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
   * What a call is judged under: the conversation's taint, or else what this call reads itself (`curl -d @../x`).
   * `isJudged`: decide() is asked about it too, which knows who would get it and which of the owner's data they have
   * seen. So the private data alone doesn't count here for such a call, but a secret or a file does.
   */
  callEgress(t: ToolDef, args: Record<string, unknown>, isJudged = false): string | undefined {
    const read = isJudged ? this.egressTaint() : this.outTaint(this.outgoing(t, args));
    return read ?? (this.guardOn() ? callTaint(t.name, args, this.taintContext(t)) : undefined);
  }

  /** What in this conversation makes a call that sends `out` ask first: a secret or a file it read, or private data. */
  outTaint(out: Outgoing): string | undefined {
    return this.egressTaint() ?? this.privateTaint(out);
  }

  /**
   * The same for the owner's private data alone (see labels.ts), which no setting answers for: `askNetworkAfterSecrets`
   * is about secrets and files. In a turn nobody watches too, where a call that asks is refused (needsAnswer).
   */
  privateTaint(out: Outgoing): string | undefined {
    return privateTaint(this.s.labels.label, out, sharedKinds(this.s.config));
  }

  /** A call as privateTaint judges it. A tool that doesn't say what it sends, and where, is never known. */
  private outgoing(t: ToolDef, args: Record<string, unknown>): Outgoing {
    const { sendsOut, runsCommand, opensAddress } = traitsOf(t);
    const isGiven = !opensAddress || this.s.openable?.has(opensAddress(args)) === true;
    return { known: !sendsOut && !runsCommand && isGiven, words: JSON.stringify(args) };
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
  offline(taint = this.outTaint(ANYWHERE)): Offline | undefined {
    if (!taint) return undefined;
    return { note: offlineNote(taint, this.endsBySetting()), localPorts: localServicePorts(this.s.config) };
  }

  /** `askNetworkAfterSecrets = false` would let a command out: the owner's private data doesn't hold it as well. */
  private endsBySetting(): boolean {
    return this.privateTaint(ANYWHERE) === undefined;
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
    const taint = this.outTaint(ANYWHERE);
    if (!taint) return { sandbox: sandboxed };
    if (this.canRunOffline()) return { sandbox: true, offline: this.offline(taint) };
    const remedy = this.endsBySetting()
      ? 'Run it yourself, start over with /clear, or set [permissions] askNetworkAfterSecrets = false.'
      : 'Run it yourself, or start over with /clear.';
    return {
      sandbox: false,
      skip: `Skipped the check \`${command}\`: this conversation ${taint}, and the sandbox can't cut the check off from the network here. ${remedy}`,
    };
  }

  /** What tainted this conversation, when the egress guard is on; scans the messages it hasn't looked at yet first. */
  egressTaint(): string | undefined {
    if (this.s.config.permissions.askNetworkAfterSecrets === false) return undefined;
    const { messages } = this.s.conversation.view;
    const { arriving } = this.s;
    this.s.egress.scan(arriving ? [...messages, arriving] : messages, this.s.cwd);
    return this.s.egress.taint;
  }
}
