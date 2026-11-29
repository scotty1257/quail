import type { Message } from 'ollama';
import { resolvePath } from '../pathutil';
import type { Risk, ToolDef } from '../tools/registry';
import { readTaintReason } from '../tools/sensitive';
import { commandNetworkReason, commandReadTaint } from '../tools/shell';
import { unwrapCall } from './request';

/**
 * The egress guard: once a conversation has read a secret or a file outside the project, every call that can send
 * data off the machine asks the human, even in auto mode and under an allow rule. A prompt injection in a web page or
 * a file could otherwise have the model read ~/.zshrc and post it somewhere in the next step, with nobody looking,
 * because network tools run without asking by default (`autoApproveNetwork`).
 *
 * The taint belongs to the conversation, not the process: a subagent shares its parent's guard (its report carries
 * what it read), /clear and a new session reset it, and a resumed or mode-switched conversation is scanned again.
 * It stays for the rest of the conversation, through compaction too. A summary can carry a secret it read, and
 * "until the content is gone" can't be checked, so the simple rule is also the safe one.
 *
 * The taint lives here and in the approval inputs, never in the system prompt or tool schemas (the cache prefix).
 */

/** Tools whose result shows the model what is in a path, and whether they read a folder (grep, list_dir). */
const PATH_READERS = new Map<string, { verb: string; search: boolean }>([
  ['read_file', { verb: 'read', search: false }],
  ['code_nav', { verb: 'read', search: false }],
  ['edit_file', { verb: 'edited', search: false }],
  ['list_dir', { verb: 'listed', search: true }],
  ['grep', { verb: 'searched', search: true }],
]);

/**
 * What one tool call put in front of the model that it should not send out, as a phrase that follows "this
 * conversation" (`read ~/.zshrc (a secret file)`), or undefined when it read only ordinary project files. Pure
 * apart from looking at the disk, and fed by the same classifiers the read approvals use (sensitive.ts, shell.ts).
 */
export function callTaint(name: string, args: Record<string, unknown>, cwd: string): string | undefined {
  if (name === 'run_command') return typeof args.command === 'string' ? commandReadTaint(args.command, cwd) : undefined;
  const reader = PATH_READERS.get(name);
  if (!reader) return;
  const path = typeof args.path === 'string' ? args.path : reader.search ? '.' : undefined;
  if (path === undefined) return;
  const read = readTaintReason(resolvePath(cwd, path), cwd, reader.search);
  return read && `${reader.verb} ${read}`;
}

/**
 * What a user message brought in: files and folders attached with `@` (the `<attached_files>` block expandMentions
 * writes) and a command run with `!` (shellContext). The user chose them, but a secret in the context is just as easy
 * to send out afterwards.
 */
export function userTaint(content: string, cwd: string): string | undefined {
  const shell = content.match(/<user_shell command=("(?:[^"\\]|\\.)*")/);
  if (shell) {
    let command: string | undefined;
    try {
      command = JSON.parse(shell[1]);
    } catch {}
    const read = command === undefined ? 'ran a command quail could not read' : commandReadTaint(command, cwd);
    if (read) return read;
  }
  const attached = content.match(/<attached_files>[\s\S]*<\/attached_files>/)?.[0];
  if (!attached) return;
  for (const m of attached.matchAll(/<(file|directory) path="([^"]*)">/g)) {
    const read = readTaintReason(resolvePath(cwd, m[2]), cwd, m[1] === 'directory');
    if (read) return `had ${read} attached`;
  }
}

/** Whether a call can send data off this machine: a network tool, an MCP tool, or a network command line. */
export function sendsOut(t: ToolDef, args: Record<string, unknown>, risk: Risk): boolean {
  if (risk === 'network' || t.sendsOut) return true;
  return t.name === 'run_command' && typeof args.command === 'string' && !!commandNetworkReason(args.command);
}

/** The approval reason shown for a network call after a taint, in the dialog and in a headless refusal. */
export const egressReason = (taint: string) => `this conversation ${taint}, so network calls ask first`;

/** One conversation's taint: the first thing it read that shouldn't leave the machine. */
export class EgressGuard {
  private first?: string;
  /** User messages already looked at, by identity (compaction and rewind replace the array, not the objects). */
  private seen = new WeakSet<object>();

  /** What tainted the conversation, or undefined. */
  get taint(): string | undefined {
    return this.first;
  }

  /** Record a taint; the first one is kept, so the reason the user sees stays the same. */
  note(what: string | undefined) {
    if (what && !this.first) this.first = what;
  }

  /**
   * Look at messages not seen before. User messages (attachments, `!` commands) always; the tool calls in assistant
   * messages only with `calls`, for a conversation loaded from disk, where quail can't tell which calls ran (a
   * declined one counts too, which only ever asks more).
   */
  scan(messages: Message[], cwd: string, calls = false) {
    for (const m of messages) {
      if (this.seen.has(m)) continue;
      this.seen.add(m);
      if (m.role === 'user') this.note(userTaint(m.content, cwd));
      if (calls && m.role === 'assistant')
        for (const c of m.tool_calls ?? []) {
          const { name, args } = unwrapCall(c.function.name, c.function.arguments);
          this.note(callTaint(name, (args ?? {}) as Record<string, unknown>, cwd));
        }
    }
  }

  /** A fresh conversation (/clear). */
  reset() {
    this.first = undefined;
    this.seen = new WeakSet();
  }
}
