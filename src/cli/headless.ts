import chalk from 'chalk';
import { RECOVERED_REASON } from '../agent/approval';
import type { NoticeTone } from '../agent/events';
import { type Draft, readyMessage } from '../agent/ready';
import type { AgentEvent, Session } from '../agent/session';
import { namedAsRan } from '../agent/storedcall';
import { callLabel } from '../interaction/calllabel';
import { tightenPermissions } from '../privatefs';
import { runProblems } from '../settings';
import { shutdown, signalExitCode } from '../shutdown';
import { autoModeWarning } from '../startup';
import { takeDbRecovery } from '../store/db';
import { theme } from '../style';
import { isLookStuck } from '../tools/envvalues';
import type { ToolResult } from '../tools/registry';
import { type RequestCost, sumCosts } from '../util/cost';
import { displayText } from '../util/text';
import { lookForReader, onClosedPipe } from './closedpipe';
import { nothingToSend } from './draft';
import { fail } from './fail';
import { print } from './print';

/** Added when quail asks because of a call written as text: it does so in every later run too, until someone says yes. */
const ALLOW_ONE = 'To go on, open the conversation with `quail -c` and allow one such call.';

/** How `-p` prints: the answer as text, one JSON object at the end, or one JSON event per line. */
export type OutputFormat = 'text' | 'json' | 'stream-json';

/**
 * The headless front end: `-p`, ask mode writing to a pipe, or no terminal to draw on. Warns about what the UI
 * would show as notices (`nothingToContinue`: what -c says when it found no conversation), runs one turn, and then runs
 * the shutdown steps whatever happened.
 */
export async function runHeadless(session: Session, message: Draft, format: OutputFormat, nothingToContinue?: string) {
  if (nothingToSend(message)) fail('Nothing to do: pass a prompt to -p');
  // The interactive path does this in housekeeping(); after the first run it only checks quail's two folders.
  tightenPermissions();
  // Mistakes in the rules of your own config.toml are on stderr already, with its other issues (src/cli.tsx).
  for (const text of [nothingToContinue, ...runProblems(session), session.settings.untrusted])
    if (text) print(process.stderr, chalk.hex(theme.warn)(`quail: ${text}\n`));
  const recovered = takeDbRecovery();
  if (recovered) print(process.stderr, chalk.hex(theme.warn)(`quail: ${recovered}\n`));
  const autoWarning = autoModeWarning(session);
  if (autoWarning) print(process.stderr, chalk.hex(theme.warn)(`quail: ${autoWarning}\n`));
  try {
    return await headless(session, message, format);
  } finally {
    shutdown.run();
    // A read that never answers would keep the finished run waiting for good.
    if (isLookStuck()) process.stdout.write('', () => process.exit());
  }
}

/** `warning: true` beside `is_error` when the call did its job but a check after it failed; nothing otherwise. */
const warningJson = (result: ToolResult) => (result.warning ? { warning: true } : {});

/** One finished tool call in the --output-format json result's `tool_calls`. */
export function toolCallJson(ev: Extract<AgentEvent, { type: 'tool_end' }>): Record<string, unknown> {
  return {
    name: ev.name,
    label: ev.label,
    is_error: !!ev.result.isError,
    ...warningJson(ev.result),
    summary: ev.result.summary,
    ms: ev.ms,
  };
}

const NOTICE_MARK: Record<NoticeTone, string> = { info: '·', accent: '·', ok: '✓', error: '✗' };

/**
 * A notice as text mode writes it to stderr, with the mark the terminal gives its tone: a dot for a routine step quail
 * took on its own (`tone: 'info'`), the warning triangle for a notice without one.
 */
export const noticeLine = (ev: { text: string; tone?: NoticeTone }) =>
  `${ev.tone ? NOTICE_MARK[ev.tone] : '▲'} ${ev.text}\n`;

/**
 * A finished tool call as text mode writes it to a terminal, on one line. The label is the model's words and the summary
 * can hold a page's title, so neither may carry an escape that writes the clipboard.
 */
export const toolLine = (ev: Extract<AgentEvent, { type: 'tool_end' }>): string =>
  `● ${callWords(ev)} → ${displayText(ev.result.summary ?? (ev.result.isError ? 'error' : 'done'))}\n`;

/** A call on one line of its own: a server or the model can choose its name and what it is about. */
const callWords = (ev: { name: string; label: string }): string =>
  displayText(`${ev.name} ${callLabel(ev.name, ev.label)}`);

/** Marks a usage whose counts are quail's estimates, in whole or in part, because the server reported none. */
const estimatedUsage = (estimated: boolean | undefined) => (estimated ? { estimated: true } : {});

/**
 * What the requests cost in US$; left out, and not 0, when nothing reported a cost. `cost_incomplete` marks one that a
 * hosted provider did not say all of, also when it said nothing.
 */
const costJson = ({ costUsd, costUnknown }: RequestCost) => ({
  ...(costUsd === undefined ? {} : { cost_usd: costUsd }),
  ...(costUnknown ? { cost_incomplete: true } : {}),
});

/** A JSON-friendly view of an agent event for --output-format stream-json. */
export function eventJson(ev: AgentEvent): Record<string, unknown> | undefined {
  switch (ev.type) {
    case 'text':
    case 'thinking':
      return { type: ev.type, text: ev.text };
    case 'assistant':
      return {
        type: 'assistant',
        content: ev.message.content,
        tool_calls: ev.message.tool_calls?.map((c) => ({ name: c.function.name, arguments: c.function.arguments })),
        usage: {
          prompt_tokens: ev.stats.promptTokens,
          cached_tokens: ev.stats.metrics.cachedTokens,
          prefill_ms: Math.round(ev.stats.metrics.prefillMs),
          output_tokens: ev.stats.evalTokens,
          tokens_per_sec: ev.stats.tokensPerSec,
          seconds: ev.stats.seconds,
          ...costJson(ev.stats.metrics),
          ...estimatedUsage(ev.stats.metrics.promptEstimated || ev.stats.metrics.decodeEstimated),
        },
      };
    case 'tool_start':
      return { type: 'tool_start', id: ev.id, name: ev.name, label: ev.label };
    case 'tool_end':
      return {
        type: 'tool_end',
        id: ev.id,
        name: ev.name,
        label: ev.label,
        is_error: !!ev.result.isError,
        ...warningJson(ev.result),
        summary: ev.result.summary,
        output: ev.result.output,
        ms: ev.ms,
      };
    case 'tool_progress':
      return { type: 'tool_progress', id: ev.id, text: ev.text };
    case 'plan':
      return { type: 'plan', steps: ev.steps };
    case 'mode':
      return { type: 'mode', plan_mode: ev.planMode, auto: ev.auto };
    case 'escalated':
      return { type: 'escalated', from: ev.from, to: ev.to, reason: ev.reason };
    case 'compacted':
      return { type: 'compacted', context_before: ev.before };
    case 'spent':
      return { type: 'spent', on: ev.on, ...costJson(ev) };
    case 'notice':
      return {
        type: 'notice',
        text: ev.text,
        ...(ev.discard ? { discard: true } : {}),
        ...(ev.ends ? { ends: true } : {}),
        ...(ev.tone ? { tone: ev.tone } : {}),
      };
    default:
      return undefined;
  }
}

/**
 * Run one turn without the UI.
 * text: the answer goes to stdout, tool activity to stderr.
 * json: one object at the end (result, session, usage, tool calls).
 * stream-json: one JSON event per line as it happens, then a final {"type":"result"} line.
 */
async function headless(session: Session, message: Draft, format: OutputFormat = 'text') {
  const ac = new AbortController();
  // The first ctrl+c stops the turn (the result still prints); a second one leaves at once.
  process.on('SIGINT', () => {
    if (!ac.signal.aborted) return ac.abort();
    shutdown.run();
    process.exit(signalExitCode('SIGINT'));
  });
  // Whatever read the answer has gone, as `| head -2` does: stop as ctrl+c does, which saves the reply so far. The
  // reader had what it wanted, so that is no failure of the run.
  let readerGone = false;
  onClosedPipe(process.stdout, () => {
    readerGone = true;
    ac.abort();
  });
  lookForReader(process.stdout);
  const err = (s: string) =>
    format === 'text' && process.stderr.isTTY && print(process.stderr, chalk.hex(theme.faint)(s));
  const emit = (o: Record<string, unknown>) => print(process.stdout, JSON.stringify(o) + '\n');
  const started = Date.now();
  let failed = false;
  let lastText = '';
  let final = '';
  let promptTokens = 0;
  let outputTokens = 0;
  let cost: RequestCost = {};
  let estimated = false;
  const tools: Record<string, unknown>[] = [];
  const skipped: string[] = [];
  let error: string | undefined;
  /** Why the last call that asked needed a human, for the line saying it was skipped. */
  let declinedReason: string | undefined;
  /** The first reason quail stopped the turn early is the run's error; later ones are the same story. */
  const endedBy = (text: string) => {
    if (error) return;
    error = text;
    if (format === 'text') print(process.stderr, `quail: ${text}\n`);
  };
  if (format === 'stream-json')
    emit({
      type: 'start',
      session_id: session.id,
      model: session.model,
      mode: session.mode,
      cwd: session.cwd,
      plan_mode: session.planMode,
      auto: session.auto,
    });
  try {
    // Read as a page's message is: `@` in the owner's typed words attaches, a bare image path is left for the tools,
    // and piped input or quail's briefing is never read (commandLineDraft). A message that can't go (an image for a
    // model that can't see) is the run's error, and nothing is sent.
    const ready = await readyMessage(session, message, {});
    if ('refused' in ready) throw new Error(ready.refused);
    const { text, images, ownWords, unread, notAttached } = ready;
    if (notAttached && format === 'stream-json') emit({ type: 'notice', text: notAttached });
    else if (notAttached) err(noticeLine({ text: notAttached }));
    for await (const ev of session.run(text, {
      images,
      ownWords,
      unread,
      signal: ac.signal,
      // Headless can't ask: auto mode approves (except dangerous calls); otherwise only safe tools run.
      // A plan from --plan is printed, not approved.
      // A call with a reason (a dangerous command, a secret read, a network call after one) is refused even with
      // --auto, and the reason is printed: there is nobody to ask, and an --allow rule doesn't lift these.
      approve: async (r) => {
        declinedReason = r.reason;
        return r.tool.name === 'exit_plan' ? 'no' : session.auto && !r.reason ? 'yes' : 'no';
      },
    })) {
      if (format === 'stream-json') {
        const j = eventJson(ev);
        if (j) emit(j);
      }
      if (ev.type === 'notice' && ev.discard) {
        // The step is redone: end the partial text and drop it from the answer.
        if (format === 'text' && lastText) print(process.stdout, `${lastText.endsWith('\n') ? '' : '\n'}\n`);
        if (format === 'text' && !process.stderr.isTTY) print(process.stderr, `quail: ${ev.text}\n`);
        lastText = '';
      }
      if (ev.type === 'text') {
        if (format === 'text') print(process.stdout, ev.text);
        lastText += ev.text;
      } else if (ev.type === 'assistant') {
        if (format === 'text' && lastText && !lastText.endsWith('\n')) print(process.stdout, '\n');
        if (ev.message.content.trim()) final = ev.message.content.trim();
        promptTokens += ev.stats.promptTokens;
        outputTokens += ev.stats.evalTokens;
        cost = sumCosts([cost, ev.stats.metrics]);
        estimated ||= !!(ev.stats.metrics.promptEstimated || ev.stats.metrics.decodeEstimated);
        lastText = '';
      } else if (ev.type === 'spent') cost = sumCosts([cost, ev]);
      else if (ev.type === 'tool_end' && !ev.result.hidden) {
        tools.push(toolCallJson(ev));
        if (ev.name === 'exit_plan') {
          final = String(ev.result.display ?? final);
          continue;
        }
        err(toolLine(ev));
        // A command the sandbox blocked is skipped too: its summary is the command's own, not 'declined', and there is
        // nobody to ask about running it outside the sandbox.
        const sandboxBlocked = !!ev.result.sandboxBlocked;
        if (ev.result.summary === 'declined' || sandboxBlocked) {
          failed = true;
          skipped.push(`${ev.name} ${ev.label}`);
          const reason = sandboxBlocked
            ? "the sandbox blocked it, and a headless run can't ask to run it outside the sandbox"
            : declinedReason?.startsWith(RECOVERED_REASON)
              ? `${declinedReason}. ${ALLOW_ONE}`
              : (declinedReason ?? 'headless runs only change files or run commands with --auto');
          if (format === 'text') print(process.stderr, `quail: skipped ${callWords(ev)} — ${reason}\n`);
        }
      } else if (ev.type === 'escalated') err(`▲ handing off to ${ev.to}: ${ev.reason}\n`);
      else if (ev.type === 'notice') {
        // A notice that ends the turn is the run's failure: the step limit, an empty reply or a stalled model.
        if (ev.ends) endedBy(ev.text);
        else err(noticeLine(ev));
      }
    }
  } catch (e) {
    if (readerGone) return;
    error = (e as Error).message;
    if (format === 'text') fail(error);
  }
  // In plan mode the plan is the result.
  const planCall = namedAsRan(session.conversation.view.messages)
    .flatMap((m) => m.tool_calls ?? [])
    .reverse()
    .find((c) => c.function.name === 'exit_plan');
  if (session.planMode && planCall) final = String((planCall.function.arguments as { plan?: string }).plan ?? final);
  if (format === 'text' && session.planMode && planCall) print(process.stdout, `${final}\n`);
  const result = {
    type: 'result',
    result: final,
    is_error: !!error || failed,
    error,
    skipped: skipped.length ? skipped : undefined,
    session_id: session.savedId ?? session.id,
    model: session.model,
    plan: session.plan.length ? session.plan : undefined,
    tool_calls: format === 'json' ? tools : undefined,
    usage: {
      prompt_tokens: promptTokens,
      output_tokens: outputTokens,
      ...costJson(cost),
      ...estimatedUsage(estimated),
    },
    duration_ms: Date.now() - started,
  };
  if (format === 'json') print(process.stdout, JSON.stringify(result, null, 2) + '\n');
  else if (format === 'stream-json') emit(result);
  if (error) process.exitCode = 1;
  else if (failed) process.exitCode = 2;
}
