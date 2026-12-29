import type { Label } from '../autonomy/label';
import { shortModel } from '../custom/agents';
import { readShownImages } from '../interaction/images';
import { UNUSABLE_EDIT } from '../interaction/refusals';
import { replyShown } from '../interaction/strip';
import { MOCKUP_TOOL } from '../tools/mockup';
import { type Risk, type ShownImage, type ToolResult, traitsOf, truncate } from '../tools/registry';
import { VIEW3D_TOOL } from '../tools/view3d';
import type { ApprovalAnswer, ApprovalRequest } from './events';
import { changesFiles } from './filehistory';
import { renderReport } from './report';
import type { Session } from './session';
import { errorResult } from './toolcall';

/** One job for a subagent, and how it reaches the parent's conversation meanwhile. */
interface SubagentJob {
  name: string;
  task: string;
  /** The parent's model: the child's is named only when it differs. */
  parentModel: string;
  signal: AbortSignal;
  progress: (t: string) => void;
  /** Tells the owner something in the parent's conversation. */
  notice: (t: string) => void;
  approve: (r: ApprovalRequest) => Promise<ApprovalAnswer>;
  /** A person answers `approve` (see TurnOptions.interactive). */
  interactive?: boolean;
  /** Holds the parent to `label`: the child may leave words with it where only their place is known (leavesWords). */
  leaves: (label: Label) => void;
}

/**
 * Run a subagent to completion and turn what it found into the task tool's result. That always says what the child's
 * conversation holds in the end: its report can have anything of it, and so can the error of one that failed.
 */
export async function runSubagent(child: Session, job: SubagentJob): Promise<ToolResult & { brings: Label }> {
  try {
    const result = await resultOf(child, job);
    return { ...result, brings: child.labels.label };
  } catch (e) {
    if (job.signal.aborted) throw e; // the parent's turn ends too, so nothing of this comes into its conversation
    return { ...errorResult(e), brings: child.labels.label };
  }
}

/**
 * The child's run, and what came of it. Its progress is shown as one line per tool it starts; its answer is asked for as
 * a structured report (one more, cached, turn of its own conversation), falling back to its last reply.
 */
async function resultOf(child: Session, o: SubagentJob): Promise<ToolResult> {
  const { name, signal } = o;
  const started = Date.now();
  let calls = 0;
  let errors = 0;
  let edited = false;
  // The child's pictures, kept once each by path: the task tool shows them as its own.
  const shown = new Map<string, ShownImage>();
  const who = child.model !== o.parentModel ? `${name} (${shortModel(child.model)})` : name;
  o.progress(`${who} agent starting…`);
  const input = child.brief ? `${child.brief}\n\nTask: ${o.task}` : o.task;
  // The notice after such a call says why nothing ran of what the owner had just changed. They answered in the parent's
  // conversation, so it is said there; the child's other notices are its own business.
  let editRefused = false;
  for await (const ev of child.run(input, {
    signal,
    interactive: o.interactive,
    approve: (r) => o.approve({ ...r, agent: name }),
  })) {
    if (ev.type === 'notice' && editRefused) o.notice(`${name} agent: ${ev.text}`);
    editRefused = ev.type === 'tool_end' && ev.result.summary === UNUSABLE_EDIT;
    if (ev.type === 'tool_start') {
      // As it starts, since one that fails or is stopped may have done half of it.
      if (leavesWords(child, ev.name, ev.risk)) o.leaves(child.labels.label);
      o.progress(`${who} · ${ev.name} ${ev.label}`.slice(0, 160));
    }
    if (ev.type === 'tool_end') {
      calls++;
      if (ev.result.isError) errors++;
      if (writesFile(child, ev.name) && !ev.result.isError) edited = true;
      if (!ev.result.isError) for (const img of readShownImages(ev.result.shownImages) ?? []) shown.set(img.path, img);
    }
  }
  // Without the note for the child that ends a reply that was cut short in a call: the parent would follow it.
  const last = child.conversation.view.messages
    .filter((m) => m.role === 'assistant' && !m.content.includes('[Interrupted'))
    .map((m) => replyShown(m.content).text.trim())
    .findLast(Boolean);
  const structured = last && !signal.aborted ? await child.report(signal).catch(() => undefined) : undefined;
  const report = structured ? renderReport(structured) : last;
  const secs = Math.round((Date.now() - started) / 1000);
  return {
    output: report
      ? `[${name} agent report]\n${truncate(report, 6000)}`
      : `The ${name} agent finished without a report (${calls} tool calls). Try a more specific task, or do it yourself.`,
    isError: !report,
    summary: `${child.model !== o.parentModel ? `${shortModel(child.model)} · ` : ''}${calls} tool call${calls === 1 ? '' : 's'}${errors ? ` (${errors} failed)` : ''} · ${secs}s`,
    display: report ? report.split('\n').slice(0, 6).join('\n') : undefined,
    ...(edited && { edited: true }),
    ...(child.textHeldBack !== undefined && { textHeldBack: true }),
    ...(shown.size && { shownImages: [...shown.values()] }),
  };
}

/** What a subagent has in common with its parent, beside the files: the mockups and the part in the 3D viewer. */
const IN_COMMON: ReadonlySet<string> = new Set([MOCKUP_TOOL, VIEW3D_TOOL]);

/**
 * Whether a subagent's call may leave words of its own where its parent can read them without their label: in a file,
 * by a command or a tool quail can't see into, or in what the two have in common. The parent's model may not have what
 * the child has read, and leaving out the report alone wouldn't keep it from that. A to-do has its label, and before a
 * memory or a note is kept the owner is asked.
 */
function leavesWords(child: Pick<Session, 'tools'>, name: string, risk: Risk = 'exec'): boolean {
  const { measured } = traitsOf(child.tools.find((t) => t.name === name));
  return IN_COMMON.has(name) || changesFiles({ risk, always: measured === 'always' });
}

/** Whether the subagent's tool of this name writes the file at its path (ToolTraits.writesPath). */
export function writesFile(child: Pick<Session, 'tools'>, name: string): boolean {
  return !!traitsOf(child.tools.find((t) => t.name === name)).writesPath;
}
