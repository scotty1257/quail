import { existsSync } from 'node:fs';
import type { ToolCall } from 'ollama';
import { resolveToolName } from '../llm/toolnames';
import { resolvePath } from '../pathutil';
import { targetPath } from '../tools/edit';
import type { ToolDef } from '../tools/registry';

/**
 * Salvaging a write_file whose reply hit its token limit mid-content. A long file can take minutes to generate on the
 * Mac; throwing it all away sends the model back to the same long call. The complete lines that arrived are written
 * instead, through the normal call path (admission, approval, history, checks), and the model is told to append the
 * rest. Ollama hands over parsed calls, so only the OpenAI-compatible backends (llama-server) can be salvaged.
 */

/** Fewer complete lines than this are not worth a write: the cut-off message tells the model to write in parts. */
const MIN_LINES = 20;

/** What a cut-off write_file left: its path, the complete lines of its content, and an append that arrived. */
export interface SalvagedWrite {
  path: string;
  content: string;
  lines: number;
  append?: true;
}

/** A salvaged write the session runs in place of the cut-off call, and what stopped the reply. */
export interface Salvaged {
  path: string;
  lines: number;
  append: boolean;
  stop: LengthStop;
}

/**
 * What ended a reply for length: the decode cap (watchdog.maxTokens) or the context window filling up. The cap is
 * larger than the room compaction keeps free for a reply (see Session.replyRoom), so a long reply late in a
 * conversation can run into the window first, and then raising the cap would not help.
 */
export interface LengthStop {
  by: 'cap' | 'window';
  tokens: number;
  /** Set for a window /tune can raise (tunesWindow). */
  tunes?: boolean;
}

/**
 * Which limit a reply that stopped for length ran into, from the server's counts. It is the cap when the reply
 * generated that many tokens, or when prompt and reply stayed clearly inside the window (a server count off by a
 * little); the window when they filled at least 95% of it. Undefined with no cap and room left: the cause is unknown.
 */
export function lengthStop(
  m: { promptTokens: number; decodeTokens: number },
  cap: number,
  window: number,
  tunes = false,
): LengthStop | undefined {
  if (cap > 0 && m.decodeTokens >= cap) return { by: 'cap', tokens: cap };
  if (m.promptTokens + m.decodeTokens >= window * 0.95)
    return { by: 'window', tokens: window, ...(tunes && { tunes }) };
  return cap > 0 ? { by: 'cap', tokens: cap } : undefined;
}

/** What the reply ran into, as the end of "Your reply …": "hit the 32768-token limit". */
export function stoppedAt(s: LengthStop): string {
  return s.by === 'cap' ? `hit the ${s.tokens}-token limit` : `filled the ${s.tokens}-token context window`;
}

/**
 * What the human can do so a reply isn't stopped again: the setting for that limit. Not /compact: the turn is still
 * running, and quail makes room by itself before its next step.
 */
export function stopRemedy(s: LengthStop): string {
  if (s.by === 'cap') return 'Raise watchdog.maxTokens if this keeps happening.';
  return s.tunes
    ? "Raise the model's context window with /tune if this keeps happening."
    : 'Raise [context] for this model in config.toml if this keeps happening.';
}

/** A JSON string value from `i` (just past its opening quote), decoded; `complete` is false when the text ran out. */
function readString(raw: string, i: number): { value: string; end: number; complete: boolean } {
  let value = '';
  while (i < raw.length) {
    const c = raw[i];
    if (c === '"') return { value, end: i + 1, complete: true };
    if (c !== '\\') {
      value += c;
      i++;
      continue;
    }
    const e = raw[i + 1];
    if (e === undefined) break; // cut between the backslash and its letter: the escape is dropped
    if (e === 'u') {
      const hex = raw.slice(i + 2, i + 6);
      if (hex.length < 4) break; // cut inside a \u escape
      value += String.fromCharCode(Number.parseInt(hex, 16));
      i += 6;
      continue;
    }
    value += { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f' }[e] ?? e; // \" \\ \/ and anything unknown as itself
    i += 2;
  }
  return { value, end: raw.length, complete: false };
}

/** The end of a non-string value starting at `i` (a literal, a number, an object or array); undefined when cut. */
function skipValue(raw: string, i: number): number | undefined {
  if (raw[i] !== '{' && raw[i] !== '[') {
    const m = /^[^,}\]\s]+/.exec(raw.slice(i));
    const end = i + (m?.[0].length ?? 0);
    return end < raw.length ? end : undefined;
  }
  let depth = 0;
  for (; i < raw.length; i++) {
    const c = raw[i];
    if (c === '"') {
      const s = readString(raw, i + 1);
      if (!s.complete) return undefined;
      i = s.end - 1;
    } else if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return undefined;
}

const skipSpace = (raw: string, i: number) => {
  while (i < raw.length && /\s/.test(raw[i])) i++;
  return i;
};

/** The top-level keys of a JSON object cut off anywhere, as far as they arrived. */
function readCutObject(raw: string): { strings: Map<string, { value: string; complete: boolean }>; append: boolean } {
  const strings = new Map<string, { value: string; complete: boolean }>();
  let append = false;
  let i = skipSpace(raw, 0);
  if (raw[i] !== '{') return { strings, append };
  i++;
  for (;;) {
    i = skipSpace(raw, i);
    if (raw[i] === ',') i = skipSpace(raw, i + 1);
    if (raw[i] !== '"') break; // the end, or not JSON quail can read
    const key = readString(raw, i + 1);
    if (!key.complete) break;
    i = skipSpace(raw, key.end);
    if (raw[i] !== ':') break;
    i = skipSpace(raw, i + 1);
    if (raw[i] === '"') {
      const value = readString(raw, i + 1);
      strings.set(key.value, value);
      if (!value.complete) break;
      i = value.end;
      continue;
    }
    const end = skipValue(raw, i);
    if (end === undefined) break;
    if (key.value === 'append') append = raw.slice(i, end) === 'true';
    i = end;
  }
  return { strings, append };
}

/** How many lines `text` holds: a final newline ends the last line rather than starting another. */
const lineCount = (text: string) => (text === '' ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0));

/**
 * What can be kept of write_file arguments cut off as `raw`: the path, which must have arrived whole, and the content
 * up to its last complete line (the whole content when it arrived whole), JSON escapes decoded. `append` is set only
 * when `"append": true` arrived. Undefined when the path is unfinished or missing, or fewer than 20 lines arrived.
 */
export function salvageWrite(raw: string): SalvagedWrite | undefined {
  const { strings, append } = readCutObject(raw);
  const path = strings.get('path');
  const content = strings.get('content');
  if (!path?.complete || !path.value || !content) return undefined;
  const kept = content.complete ? content.value : content.value.slice(0, content.value.lastIndexOf('\n') + 1);
  const lines = lineCount(kept);
  if (lines < MIN_LINES) return undefined;
  return { path: path.value, content: kept, lines, ...(append ? { append: true as const } : {}) };
}

/**
 * Whether a plain write to `path` could overwrite something: the file exists, or an earlier call of the same reply
 * (which runs first) names it. write_file's schema puts `append` after `content`, so a cut-off call that meant to
 * append looks like a plain write; overwriting the file with the next part would lose the parts before it.
 */
function mightOverwrite(path: string, earlier: ToolCall[], cwd: string): boolean {
  const abs = resolvePath(cwd, path);
  if (existsSync(targetPath(cwd, path))) return true;
  return earlier.some((c) => {
    const p = c.function.arguments?.path;
    return typeof p === 'string' && resolvePath(cwd, p) === abs;
  });
}

/**
 * The salvage of a reply cut off for length (`stop`), when its last call is a write_file that can be
 * salvaged: that call's arguments are replaced, in place, with the salvaged ones, so the reply is stored, shown and
 * run as the write that will happen. Call it before the reply is stored. `raw` is the call's unfinished argument
 * text (Stats.cutOffArguments). Undefined, and the calls untouched, when nothing can be salvaged.
 */
export function salvageCutOff(
  calls: ToolCall[],
  raw: string | undefined,
  o: { cwd: string; byName: Map<string, ToolDef>; stop: LengthStop },
): Salvaged | undefined {
  const last = calls.at(-1);
  if (!last || raw === undefined || !o.byName.has('write_file')) return undefined;
  if (resolveToolName(last.function.name, o.byName).name !== 'write_file') return undefined;
  const s = salvageWrite(raw);
  if (!s) return undefined;
  if (!s.append && mightOverwrite(s.path, calls.slice(0, -1), o.cwd)) return undefined;
  last.function.arguments = { path: s.path, content: s.content, ...(s.append ? { append: true } : {}) };
  return { path: s.path, lines: s.lines, append: !!s.append, stop: o.stop };
}

/** The line a salvaged write's result ends with: what was written and where the model picks up. */
export function salvageNote(s: Salvaged, wrote: boolean): string {
  const hit = `Your reply ${stoppedAt(s.stop)}.`;
  if (!wrote) return `${hit} Only the first ${s.lines} lines of this write_file call arrived.`;
  if (s.append)
    return `${hit} The first ${s.lines} lines of this part were added to ${s.path}. Continue from the line after them with write_file and append: true.`;
  return `${hit} Lines 1–${s.lines} of ${s.path} were written. Continue from line ${s.lines + 1} with write_file and append: true.`;
}

/** The human's notice for a salvaged write: why the model's file arrives in parts, and what keeps it from happening. */
export function salvageNotice(s: Salvaged): string {
  return `The model's reply ${stoppedAt(s.stop)} in the middle of writing ${s.path}: its ${s.lines} complete lines go through as a write_file call, and the model is asked to write the rest. ${stopRemedy(s.stop)}`;
}
