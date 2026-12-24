/**
 * Fenced code blocks in a Markdown answer, in order. A fence is three or more backticks at the start of a line, and
 * it closes only on a fence of backticks at least as long with nothing after them, so an answer that shows Markdown
 * inside four backticks stays one block. A block never closed is not a block, as before.
 */
export function codeBlocks(md: string): { lang: string; code: string }[] {
  const blocks: { lang: string; code: string }[] = [];
  let open: { lang: string; width: number; lines: string[] } | undefined;
  for (const line of md.split('\n')) {
    if (!open) {
      const m = line.match(/^ {0,3}(`{3,})([^`]*)$/);
      if (m) open = { lang: m[2].trim(), width: m[1].length, lines: [] };
      continue;
    }
    const close = line.match(/^ {0,3}(`{3,})\s*$/);
    if (close && close[1].length >= open.width) {
      blocks.push({ lang: open.lang, code: open.lines.join('\n') });
      open = undefined;
    } else open.lines.push(line);
  }
  return blocks;
}

export type CopyPick =
  | { kind: 'copy'; text: string; what: string }
  | { kind: 'list'; md: string }
  | { kind: 'info'; text: string }
  | { kind: 'usage'; text: string };

/**
 * Decide `/copy`: no argument copies the whole answer, `code` the last block, `<n>` block n, `list` lists them. Any
 * other word is refused: copying the answer for it would replace what is on the clipboard with something not asked for.
 */
export function pickCopy(answer: string, arg: string): CopyPick {
  const blocks = codeBlocks(answer);
  if (arg === 'list') {
    if (!blocks.length) return { kind: 'info', text: 'The last answer has no code blocks' };
    return {
      kind: 'list',
      md: [
        '**Code blocks in the last answer** — `/copy <n>` copies one',
        '',
        ...blocks.map(
          (b, i) =>
            `${i + 1}. \`${b.lang || 'text'}\` · ${b.code.split('\n').length} line${b.code.split('\n').length === 1 ? '' : 's'} — \`${b.code.split('\n')[0].slice(0, 60).replace(/`/g, "'")}\``,
        ),
      ].join('\n'),
    };
  }
  if (arg === 'code' || /^\d+$/.test(arg)) {
    if (!blocks.length) return { kind: 'info', text: 'The last answer has no code block' };
    const n = arg === 'code' ? blocks.length : Number(arg);
    if (n < 1 || n > blocks.length)
      return {
        kind: 'info',
        text: `The last answer has ${blocks.length} code block${blocks.length === 1 ? '' : 's'} — /copy list shows them`,
      };
    return { kind: 'copy', text: blocks[n - 1].code, what: `code block ${n} of ${blocks.length}` };
  }
  if (arg) return { kind: 'usage', text: 'Usage: /copy [code|<n>|list|html]' };
  return { kind: 'copy', text: answer, what: 'answer' };
}
