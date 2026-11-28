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

/**
 * Diagnostics as compiler-style lines (`file:line:col: error CODE: message`), the format small models already know.
 * Keeps severities up to `minSeverity` (1 = errors only), sorted by line, at most `max` of them.
 */
export function formatDiagnostics(file: string, diags: Diagnostic[], minSeverity = 1, max = 25): string {
  const shown = diags
    .filter((d) => (d.severity ?? 1) <= minSeverity)
    .sort((a, b) => a.range.start.line - b.range.start.line);
  const lines = shown.slice(0, max).map((d) => {
    const code = d.code !== undefined ? ` ${d.source ? `${d.source} ` : ''}${d.code}` : d.source ? ` ${d.source}` : '';
    return `${file}:${d.range.start.line + 1}:${d.range.start.character + 1}: ${SEVERITY[d.severity ?? 1] || 'error'}${code}: ${d.message.split('\n').join(' ').slice(0, 300)}`;
  });
  if (shown.length > max) lines.push(`… ${shown.length - max} more`);
  return lines.join('\n');
}
