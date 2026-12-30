import { readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { charsPerToken, classify, estimateTokens } from '../llm/tokens';
import { dataDir, moneyScratchDir } from '../paths';
import { ensurePrivateDir, writePrivateFile } from '../privatefs';
import { normalizeText, splitsPair } from '../util/text';

/**
 * Every tool result gets a token cap. Over the cap, the model sees the head and the tail with a marker saying what
 * was cut and how to get it, and the full output goes to a scratch file whose path, size and line count are in the
 * result. Nothing is lost, and one noisy command can't eat the context window.
 */
export interface CapOptions {
  tool: string;
  maxTokens: number;
  model?: string;
  /** Where full outputs are kept (<data>/scratch/<session>). Undefined for one that may not be: the rest of it is cut. */
  scratchDir: string | undefined;
  /** How to get at the omitted part, phrased for the model. */
  hint?: string;
}

export interface Capped {
  text: string;
  capped: boolean;
  /** The full output, when it was cut. */
  file?: string;
  lines?: number;
  bytes?: number;
}

export const scratchRoot = () => join(dataDir(), 'scratch');

/** Remove scratch folders older than a week (run at startup; cheap). */
export function sweepScratch(days = 7) {
  const cutoff = Date.now() - days * 86_400_000;
  for (const root of [scratchRoot(), moneyScratchDir()]) {
    try {
      for (const d of readdirSync(root)) {
        const p = join(root, d);
        if (statSync(p).mtimeMs < cutoff) rmSync(p, { recursive: true, force: true });
      }
    } catch {}
  }
}

/** Text that is really binary: NUL bytes, or mostly replacement characters from invalid UTF-8. */
export function looksBinary(s: string): boolean {
  if (s.includes('\u0000')) return true;
  const sample = s.slice(0, 8000);
  const bad = (sample.match(/�/g) ?? []).length;
  return sample.length > 0 && bad / sample.length > 0.1;
}

/** `at`, moved one step when a cut there would split a surrogate pair (an emoji or other astral character). */
function safeCut(s: string, at: number, towardStart: boolean): number {
  const cut = Math.max(0, Math.min(at, s.length));
  if (!splitsPair(s, cut)) return cut;
  return towardStart ? cut - 1 : cut + 1;
}

/** Prefer cutting at a line break near `at` (within 20% of the budget), else at `at`. */
function lineCut(s: string, at: number, towardStart: boolean, slack: number): number {
  if (towardStart) {
    const nl = s.lastIndexOf('\n', at);
    return nl >= 0 && at - nl <= slack ? nl + 1 : safeCut(s, at, true);
  }
  const nl = s.indexOf('\n', at);
  return nl >= 0 && nl - at <= slack ? nl + 1 : safeCut(s, at, false);
}

export function capOutput(raw: string, o: CapOptions): Capped {
  const bytes = Buffer.byteLength(raw);
  if (looksBinary(raw)) {
    const file = save(raw, o);
    return {
      text: `[binary output: ${bytes.toLocaleString()} bytes, not shown${file ? ` — saved to ${file}` : ''}]`,
      capped: true,
      file,
      bytes,
      lines: 0,
    };
  }
  const text = normalizeText(raw);
  if (!text || o.maxTokens <= 0 || estimateTokens(text, { model: o.model }) <= o.maxTokens)
    return { text, capped: false };

  const lines = text.split('\n').length;
  const cpt = charsPerToken(classify(text), o.model) / 1.15; // same headroom as the estimate
  const budget = Math.max(200, Math.floor(o.maxTokens * cpt) - 400); // room for the marker
  const headEnd = lineCut(text, Math.floor(budget * 0.6), true, Math.floor(budget * 0.12));
  const tailStart = lineCut(text, text.length - Math.floor(budget * 0.35), false, Math.floor(budget * 0.07));
  if (tailStart <= headEnd) return { text, capped: false };
  const head = text.slice(0, headEnd);
  const tail = text.slice(tailStart);
  const omitted = text.slice(headEnd, tailStart);
  const firstOmitted = head.split('\n').length;
  const omittedLines = omitted.split('\n').length - 1;
  const file = save(text, o);
  const where = file ? ` Full output (${lines.toLocaleString()} lines, ${bytes.toLocaleString()} bytes): ${file}.` : '';
  const how =
    o.hint ??
    (file
      ? `read_file ${file} with offset ${firstOmitted} to see the rest, or grep it.`
      : 'narrow the request to see the rest.');
  const marker = `\n[… ${omittedLines ? `lines ${firstOmitted}–${firstOmitted + omittedLines - 1} (${omitted.length.toLocaleString()} characters)` : `${omitted.length.toLocaleString()} characters`} omitted.${where} To see them: ${how}]\n`;
  return { text: `${head}${head.endsWith('\n') ? '' : '\n'}${marker}${tail}`, capped: true, file, lines, bytes };
}

/**
 * A result its tool already shortened (run_command's summary of a long failing test run): `full` goes to the scratch
 * file like any capped output, and the line naming it ends the text. When the file can't be written, the model gets
 * `full` through the usual cap instead, so a summary never stands in for output nobody can read.
 */
export function capSummarised(short: string, full: string, o: CapOptions): Capped {
  const text = normalizeText(full);
  const file = save(text, o);
  if (!file) return capOutput(full, o);
  const lines = text.split('\n').length;
  const bytes = Buffer.byteLength(text);
  const shown = capOutput(short, { ...o, tool: `${o.tool}-summary` }).text;
  const marker = `[Full output (${lines.toLocaleString()} lines, ${bytes.toLocaleString()} bytes): ${file}. To see it: read_file ${file}, or grep it.]`;
  return { text: `${shown}\n${marker}`, capped: true, file, lines, bytes };
}

/**
 * The next free number in `dir`: one past the highest NNN- prefix there. A counter held in memory restarted at 1 in
 * every process, so after a resume a new output replaced the file an earlier one pointed to (#301).
 */
function nextNumber(dir: string): number {
  let highest = 0;
  for (const name of readdirSync(dir)) highest = Math.max(highest, Number(/^(\d+)-/.exec(name)?.[1] ?? 0));
  return highest + 1;
}

function save(text: string, { scratchDir, tool: name }: CapOptions): string | undefined {
  if (scratchDir === undefined) return undefined;
  try {
    ensurePrivateDir(scratchDir);
    const tool = name.replace(/[^\w.-]+/g, '_');
    const file = join(scratchDir, `${String(nextNumber(scratchDir)).padStart(3, '0')}-${tool}.txt`);
    writePrivateFile(file, text);
    return file;
  } catch {
    return undefined;
  }
}
