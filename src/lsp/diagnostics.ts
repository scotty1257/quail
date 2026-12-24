import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Diagnostic } from './protocol';

/** A file URI as a path relative to `cwd`, or absolute when it is outside; the URI itself when it isn't a file. */
export function uriToRel(uri: string, cwd: string): string {
  try {
    const p = fileURLToPath(uri);
    const r = relative(cwd, p);
    return r.startsWith('..') ? p : r;
  } catch {
    return uri;
  }
}

const SEVERITY = ['', 'error', 'warning', 'info', 'hint'];

/** The diagnostics up to `minSeverity` (1 = errors only), by line: what the text lists, and a card with it. */
export function listedDiagnostics(diags: Diagnostic[], minSeverity: number): Diagnostic[] {
  return diags.filter((d) => (d.severity ?? 1) <= minSeverity).sort((a, b) => a.range.start.line - b.range.start.line);
}

/** A severity's name; one that is missing or unknown counts as an error. */
export const severityName = (d: Diagnostic) => SEVERITY[d.severity ?? 1] || 'error';

/** Who reported it and under which code (`ts 2304`) for a card, or empty when the server says neither. */
export const diagnosticCode = (d: Diagnostic) =>
  [d.source, d.code].filter((part) => part !== undefined && part !== null && part !== '').join(' ');

/**
 * Diagnostics as compiler-style lines (`file:line:col: error CODE: message`), the format small models already know.
 * Keeps severities up to `minSeverity` (1 = errors only), sorted by line, at most `max` of them.
 */
export function formatDiagnostics(file: string, diags: Diagnostic[], minSeverity = 1, max = 25): string {
  const shown = listedDiagnostics(diags, minSeverity);
  const lines = shown.slice(0, max).map((d) => {
    const code = d.code !== undefined ? ` ${d.source ? `${d.source} ` : ''}${d.code}` : d.source ? ` ${d.source}` : '';
    return `${file}:${d.range.start.line + 1}:${d.range.start.character + 1}: ${severityName(d)}${code}: ${d.message.split('\n').join(' ').slice(0, 300)}`;
  });
  if (shown.length > max) lines.push(`… ${shown.length - max} more`);
  return lines.join('\n');
}
