import { join } from 'node:path';
import type { Message } from 'ollama';
import type { Config } from '../config';
import type { Viewer3d } from '../model3d/viewer';
import { canSandbox, type Offline, sandboxRootProblem } from '../sandbox';
import type { Settings } from '../settings';
import { sendsPicture } from '../tools/classify';
import { scratchRoot } from '../tools/output';
import { type Destination, type ToolDef, traitsOf } from '../tools/registry';
import type { Reads } from '../tools/sensitive';
import {
  callReads,
  callTookScreen,
  type Egress,
  type EgressGuard,
  localServicePorts,
  offlineNote,
  readsBeforeRun,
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
   * What a call is judged under: the secret the conversation read, or a page where the owner may be signed in, or else
   * what this call reads itself (`curl -d @../x`). An ordinary file outside the project counts for the call that reads
   * it and no other. So does a picture of the screen, but only where the line itself says that it sends something: any
   * other runs as it would have, with the network on in the sandbox, since nobody has tried whether `screencapture`
   * works there without it. `reads` is what the call reads, for a caller that has looked.
   *
   * For a call that sends to one site only, the signed-in pages of that site are left out, and all of them once the
   * owner said yes to the site; until then the question is one for the site (Egress.covers).
   */
  callEgress(t: ToolDef, args: Record<string, unknown>, reads?: Reads): Egress | undefined {
    if (!this.guardOn()) return undefined;
    const to = t.sendsTo?.(args);
    const known = this.egressTaint(to);
    // Where there is no secret, and somebody to ask, a page is what it is about.
    const isPage = typeof to === 'object' && !this.s.egress.secret && !this.s.unattended;
    if (known) return { read: known, ...(isPage && { covers: to.site }) };
    const { secret, outside, screen } = reads ?? this.readsOfCall(t, args);
    if (secret) return { read: secret };
    if (outside) return { read: outside, thisCall: true };
    const isSent = screen && (traitsOf(t).sendsOut || sendsPicture(String(args.command)));
    return isSent ? { read: 'took a picture of the screen', thisCall: true } : undefined;
  }

  /**
   * What a call reads as the disk is now (callReads), also when the guard's questions are off. Once a secret is known,
   * only a picture of the screen adds to it, and the disk isn't looked at. A signed-in page says nothing of secrets.
   */
  readsOfCall(t: ToolDef, args: Record<string, unknown>): Reads {
    this.scan();
    const context = this.taintContext(t);
    return this.s.egress.secret ? callTookScreen(t.name, args, context) : callReads(t.name, args, context);
  }

  /**
   * Notes what a call that starts now reads. `found` is what readsOfCall said of it when it was judged: once it has
   * run, a file that it moved away can't be found any more.
   */
  noteBeforeRun(t: ToolDef, args: Record<string, unknown>, found: Reads): void {
    this.s.egress.note(readsBeforeRun(t.name, args, this.taintContext(t), found));
  }

  /**
   * The sites whose signed-in pages the conversation read, from which a browser call leads to no further one unasked.
   * None once it has read a secret, too: every such call asks then, and the yes is to that call wherever it leads.
   */
  signedInRead(): readonly string[] {
    return this.guardOn() && !this.s.egress.secret ? this.s.egress.signedIn : [];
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
   * The secret or the signed-in page that tainted this conversation, when the egress guard is on. With nobody there to
   * ask, an ordinary file outside the project counts too. For a call that sends to one site only (`to`), a signed-in
   * page counts only when it is news there (EgressGuard.taintBeside).
   */
  egressTaint(to: Destination | true = true): string | undefined {
    if (this.anyRead() === undefined) return undefined;
    const { egress, unattended } = this.s;
    return egress.taintBeside(to) ?? (unattended ? egress.outside : undefined);
  }

  /**
   * What the conversation read that keeps it from a model elsewhere its owner didn't choose (Session.sendsOutTo), when
   * the egress guard is on: a secret, a signed-in page, or else an ordinary file outside the project. Scans the messages
   * it hasn't looked at yet first.
   */
  anyRead(): string | undefined {
    if (!this.guardOn()) return undefined;
    this.scan();
    return this.s.egress.anyRead;
  }

  /** Whether a command in this conversation took a picture of the screen, also when the guard's questions are off. */
  tookScreen(): boolean {
    this.scan();
    return this.s.egress.tookScreen;
  }

  private scan(): void {
    const { messages } = this.s.conversation.view;
    const { arriving } = this.s;
    this.s.egress.scan(arriving ? [...messages, arriving] : messages, this.s.cwd);
  }
}
