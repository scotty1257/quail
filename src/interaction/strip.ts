import { INPUT_END, INPUT_MARK, withoutInputTags } from './pipedtext';

/** Remove injected context (web results, git status, hooks, attachments) from a stored user message, for display. */
export function stripContext(content: string): string {
  return withoutAdded(content, false);
}

/**
 * A stored user message as a search matches it (searchSessions in src/store/db.ts): what stripContext shows, less an
 * <api_reference> appended to an automatic check, and with the two things quail adds that are a record of the
 * conversation rather than context for the next turn. A compaction summary is the only record left of the turns it
 * replaced, and a `!` run's output is what the owner ran, as a tool's result is. Their tags are left out, so `exit`
 * does not find every `!` run, nor `input` every message with piped text.
 */
export function searchableText(content: string): string {
  return withoutAdded(content, true);
}

/**
 * A stored tool result as a search matches it: without the reminder quail appends to the newest message before each
 * request (src/agent/session.ts, writeReminder), the <api_reference> it appends to a failed check (withHints in
 * src/agent/feedback.ts) or the line it closes a list on a card with (LIST_CARD_LINE), which would otherwise match most
 * conversations for words such as "read-only" or "card".
 */
export function searchableToolText(content: string): string {
  const text = cutTrailing(withoutReminder(content), ...API_REFERENCE);
  return text.endsWith(`\n${LIST_CARD_LINE}`) ? text.slice(0, -LIST_CARD_LINE.length - 1) : text;
}

/**
 * A stored message without what quail reminded the model of at its end (src/agent/session.ts, writeReminder): one
 * block, or more when a step was asked again. Only blocks at the very end are quail's: a command can print a saved
 * conversation, which has reminders of its own, and what it printed after them stays. So does a last block that was
 * closed before its end, since what follows the first closing tag isn't quail's.
 */
export function withoutReminder(content: string): string {
  let end = content;
  const close = '</reminder>';
  while (end.endsWith(close)) {
    const at = end.lastIndexOf('\n\n<reminder>');
    if (at < 0 || end.indexOf(close, at) < end.length - close.length) break;
    end = end.slice(0, at);
  }
  return end;
}

/**
 * The closing line of a todo list or a notes search whose card the user sees (src/tools/personal.ts): the list is
 * already on screen, so the answer should say what matters about it rather than read it out again.
 */
export const LIST_CARD_LINE = 'The user sees this list on a card: say what matters about it without reading it back.';

/** The blocks quail appends to a stored message, each as the text that opens it and the tag that closes it. */
const ATTACHED_FILES = ['\n\n<attached_files>', '</attached_files>'] as const;
const API_REFERENCE = ['\n\n<api_reference>', '</api_reference>'] as const;
const INPUT = [INPUT_MARK, INPUT_END] as const;

/**
 * `s` cut at the first `open` when it ends with `close` after it: what /open[\s\S]*close$/ removes, in linear time.
 * That expression is tried again from every `open`, so a message holding many of them and not ending in `close`
 * took 28 s to strip at 1 MB, and a search strips every message that holds its words.
 */
function cutTrailing(s: string, open: string, close: string): string {
  if (!s.endsWith(close)) return s;
  const at = s.indexOf(open);
  return at >= 0 && at + open.length <= s.length - close.length ? s.slice(0, at) : s;
}

/** A `!` run as shellContext (src/attachments.ts) stores it: the command, then the rest of the opening tag. */
const USER_SHELL = /^<user_shell command=("(?:[^"\\]|\\.)*")/;

/**
 * A stored user message without what quail added to it: stripContext's text, or with `record` searchableText's,
 * which also leaves out an appended <api_reference> and keeps a compaction summary's text and a `!` run's output.
 */
function withoutAdded(content: string, record: boolean): string {
  // A summary rides on whatever message comes first after a compaction, a `!` run included.
  const leading = LEADING_SUMMARY.exec(content)?.[0] ?? '';
  const run = content.slice(leading.length);
  const shell = run.match(USER_SHELL);
  if (shell) {
    try {
      const command = `! ${JSON.parse(shell[1])}`;
      if (!record) return command;
      const output = withoutReminder(run)
        .slice(shell[0].length)
        .replace(/^[^>\n]*>\n?/, '')
        .replace(/\n?<\/user_shell>\s*$/, '');
      return [...(leading ? [summaryText(leading)] : []), command, output].join('\n\n');
    } catch {}
  }
  const summaries: string[] = [];
  let out = cutTrailing(withoutReminder(content), ...ATTACHED_FILES);
  if (record) out = cutTrailing(out, ...API_REFERENCE);
  // Blocks the harness puts in front of what you typed, in whatever order they were added.
  for (let prev = ''; prev !== out; ) {
    prev = out;
    out = out
      .replace(LEADING_SUMMARY, (block) => {
        if (record) summaries.push(summaryText(block));
        return '';
      })
      .replace(LEADING_PROJECT_FILES, '')
      .replace(/^<context>[\s\S]*?<\/context>\n\n/, '')
      .replace(/^<web_results[\s\S]*?<\/web_results>\n[^\n]*\n\n/, '')
      .replace(/^<git_status>[\s\S]*?<\/git_status>\n\n/, '')
      .replace(/^<api_reference>[\s\S]*?<\/api_reference>\n\n/, '')
      .replace(/^<hook_context>[\s\S]*?<\/hook_context>\n\n/, '');
  }
  return [...summaries, record ? withoutInputTags(out) : out].join('\n\n');
}

/** A stretch of a stored user message, for a reader that may shorten some of it (messageParts). */
export interface MessagePart {
  text: string;
  /**
   * Who wrote it. 'tag' is quail's own markup, and a summary or a block other code looks for: it must stay as it is,
   * or stripContext would take the rest of the message for the owner's words. 'added' is what quail put between tags.
   */
  from: 'tag' | 'added' | 'owner';
  /** What the owner knows an added part as. */
  name?: string;
}

/** The blocks in front of a message whose text may be shortened: the opening tag, the text, and the rest. */
const LEADING_ADDED: [RegExp, string][] = [
  [/^(<web_results[\s\S]*?>\n)([\s\S]*?)(\n<\/web_results>\n[^\n]*\n\n)/, 'the web results'],
  ...['context', 'git_status', 'api_reference', 'hook_context'].map((tag): [RegExp, string] => [
    new RegExp(`^(<${tag}>)([\\s\\S]*?)(</${tag}>\\n\\n)`),
    'what quail added to your message',
  ]),
  [/^(<user_shell command="(?:[^"\\]|\\.)*"[^>\n]*>\n)([\s\S]*)(\n<\/user_shell>\s*)$/, 'the output of a ! command'],
];

/** One attached file or folder: its opening tag, its text and its closing tag, up to the next one or the end. */
const ATTACHED_FILE =
  /(<(file|directory) path="[^\n]*">\n)([\s\S]*?)(\n<\/\2>)(?=\n<(?:file|directory|skipped) path="|\n<\/attached_files>$)/g;

/** A stored user message split by who wrote what. The parts' texts joined are the message. */
export function messageParts(content: string): MessagePart[] {
  const front: MessagePart[] = [];
  const back: MessagePart[] = [];
  const tag = (text: string): MessagePart => ({ text, from: 'tag' });
  let rest = content;
  for (let block = leadingBlock(rest); block; block = leadingBlock(rest)) {
    front.push(...block);
    rest = rest.slice(block.reduce((a, p) => a + p.text.length, 0));
  }
  const unreminded = withoutReminder(rest);
  const asked = cutTrailing(unreminded, ...ATTACHED_FILES);
  back.push(...attachedParts(unreminded.slice(asked.length)), tag(rest.slice(unreminded.length)));
  const typed = cutTrailing(asked, ...INPUT);
  if (typed.length < asked.length) {
    const input = asked.slice(typed.length + INPUT[0].length, -INPUT[1].length);
    back.unshift(tag(INPUT[0]), { text: input, from: 'added', name: 'the piped input' }, tag(INPUT[1]));
  }
  return [...front, { text: typed, from: 'owner' as const }, ...back].filter((p) => p.text);
}

/** The parts of the block that `text` starts with, if quail put one there. */
function leadingBlock(text: string): MessagePart[] | undefined {
  const whole = LEADING_SUMMARY.exec(text) ?? LEADING_PROJECT_FILES.exec(text);
  if (whole) return [{ text: whole[0], from: 'tag' }];
  for (const [block, name] of LEADING_ADDED) {
    const m = block.exec(text);
    if (!m) continue;
    return [
      { text: m[1], from: 'tag' },
      { text: m[2], from: 'added', name },
      { text: m[3], from: 'tag' },
    ];
  }
}

/** An <attached_files> block as parts: each file's text by itself, so that no file's tags can be cut. */
function attachedParts(block: string): MessagePart[] {
  const parts: MessagePart[] = [];
  let from = 0;
  for (const m of block.matchAll(ATTACHED_FILE)) {
    const start = m.index + m[1].length;
    parts.push({ text: block.slice(from, start), from: 'tag' });
    parts.push({ text: m[3], from: 'added', name: 'a file attached to your message' });
    from = start + m[3].length;
  }
  return [...parts, { text: block.slice(from), from: 'tag' }];
}

/** The text of a summary block (LEADING_SUMMARY), without its tags. */
function summaryText(block: string): string {
  return block.replace(/^<conversation_summary>\n?/, '').replace(/\n?<\/conversation_summary>\n\n$/, '');
}

/**
 * The summary block compaction puts in front of the first kept message (see `withSummary` in src/agent/compaction.ts).
 * The one definition: compaction replaces it, the classifier of older saves (src/agent/kind.ts) skips it, and a session
 * looks for it to know whether any message still carries the summary.
 */
export const LEADING_SUMMARY = /^<conversation_summary>[\s\S]*?<\/conversation_summary>\n\n/;

/**
 * Code mode's <project_files> block in front of a message (projectFilesBlock in src/modes): the project's files and
 * map, or the files changed since. Context the harness sends again when it is gone, never part of what was said.
 */
export const LEADING_PROJECT_FILES = /^<project_files>\n[\s\S]*?\n<\/project_files>\n\n/;

/** The line a harness message is known by: its first, once a compaction summary in front of it is set aside. */
export function harnessNoteLine(content: string): string {
  return content.replace(LEADING_SUMMARY, '').split('\n')[0];
}

/**
 * What the session ends an interrupted reply with, so the model knows it was cut off (see the agent loop's
 * `finally`). A reply that is only this note says nothing of its own, which a client folding a turn needs to know.
 */
export const INTERRUPTED_NOTE = '[Interrupted by the user — stop here unless asked to continue.]';

/**
 * What ends a reply that was cut short inside a call it wrote as text, which is left out of it. Without this the model
 * would make the same long call again, and a reply that was nothing else would leave two messages in the user's role in
 * a row, which some models' templates refuse.
 */
export const CUT_CALL_NOTE =
  '[Cut off inside a tool call, which was not run. If asked to continue, make it again, and write long content in smaller parts.]';

/** What a client shows where a reply was cut off, live and in a reopened or shared conversation. */
export const INTERRUPTED = 'Interrupted';

const SHOWN_FOR = new Map([
  [INTERRUPTED_NOTE, INTERRUPTED],
  [CUT_CALL_NOTE, 'Cut off in a tool call, which was not run'],
]);

/**
 * A stored reply as the owner should read it: its own words, and how it `stopped` when quail ended them with a note.
 * The note is for the model, so a client says that in its place.
 */
export function replyShown(content: string): { text: string; stopped?: string } {
  const words = content.trimEnd();
  for (const [note, stopped] of SHOWN_FOR)
    if (words.endsWith(note)) return { text: words.slice(0, -note.length).trimEnd(), stopped };
  return { text: content };
}
