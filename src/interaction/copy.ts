/** Fenced code blocks in a Markdown answer, in order. */
export function codeBlocks(md: string): { lang: string; code: string }[] {
  return [...md.matchAll(/```([^\n`]*)\n([\s\S]*?)```/g)].map((m) => ({
    lang: m[1].trim(),
    code: m[2].replace(/\n$/, ''),
  }));
}

export type CopyPick =
  | { kind: 'copy'; text: string; what: string }
  | { kind: 'list'; md: string }
  | { kind: 'info'; text: string };

/** Decide `/copy`: no argument copies the whole answer, `code` the last block, `<n>` block n, `list` lists them. */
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
  return { kind: 'copy', text: answer, what: 'answer' };
}
