import chalk from 'chalk';
import { fileLink } from './links';
import { theme } from './theme';

export interface DiffSummary {
  files: { path: string; added: number; removed: number }[];
  added: number;
  removed: number;
}

/** Files and +/− line counts in a unified git patch. */
export function summarizeDiff(patch: string): DiffSummary {
  const files: DiffSummary['files'] = [];
  let cur: DiffSummary['files'][number] | undefined;
  for (const line of patch.split('\n')) {
    const head = /^diff --git a\/(.*) b\/(.*)$/.exec(line);
    if (head) {
      files.push((cur = { path: head[2], added: 0, removed: 0 }));
      continue;
    }
    if (!cur || line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) cur.added++;
    else if (line.startsWith('-')) cur.removed++;
  }
  return { files, added: files.reduce((n, f) => n + f.added, 0), removed: files.reduce((n, f) => n + f.removed, 0) };
}

/** A patch coloured for the terminal: a per-file summary, then hunks, cut at `maxLines`. */
export function renderDiff(patch: string, maxLines = 400, cwd?: string): string {
  const sum = summarizeDiff(patch);
  if (!sum.files.length) return chalk.hex(theme.muted)('No changes.');
  const green = chalk.hex(theme.ok);
  const red = chalk.hex(theme.err);
  const faint = chalk.hex(theme.faint);
  const out: string[] = [
    chalk.bold.hex(theme.cream)(`${sum.files.length} file${sum.files.length === 1 ? '' : 's'} changed `) +
      green(`+${sum.added}`) +
      ' ' +
      red(`−${sum.removed}`),
    ...sum.files.map((f) => `  ${fileLink(f.path, f.path, cwd)} ${green(`+${f.added}`)} ${red(`−${f.removed}`)}`),
    '',
  ];
  const body = patch.split('\n');
  let shown = 0;
  for (const line of body) {
    if (shown >= maxLines) break;
    // Drop git's plumbing lines; the file header says enough.
    if (/^(index |similarity |rename |new file mode|deleted file mode|old mode|new mode|\+\+\+ |--- )/.test(line))
      continue;
    let styled: string;
    const head = /^diff --git a\/(.*) b\/(.*)$/.exec(line);
    if (head) styled = (shown ? '\n' : '') + chalk.bold.hex(theme.accent)(`▍ ${fileLink(head[2], head[2], cwd)}`);
    else if (line.startsWith('@@'))
      styled = faint(line.replace(/^(@@[^@]*@@)(.*)$/, '$1') + chalk.hex(theme.muted)(line.replace(/^@@[^@]*@@/, '')));
    else if (line.startsWith('+')) styled = green(line);
    else if (line.startsWith('-')) styled = red(line);
    else if (line.startsWith('\\')) styled = faint(line);
    else styled = line;
    out.push(styled);
    shown++;
  }
  const rest =
    body.filter(
      (l) => !/^(index |similarity |rename |new file mode|deleted file mode|old mode|new mode|\+\+\+ |--- )/.test(l),
    ).length - shown;
  if (rest > 1) out.push(faint(`… ${rest} more lines (git diff shows them all)`));
  return out.join('\n');
}
