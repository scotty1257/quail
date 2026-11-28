/** Synthetic inputs shared by the render benchmarks and the tests that pin their behaviour. */

/** A code block of `n` lines of plausible TypeScript, with a multi-line comment and template literal now and then. */
export function codeLines(n: number, seed = 0): string[] {
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const k = (i + seed) % 9;
    if (k === 0) out.push(`export function step${i}(input: string, count = ${i}): string {`);
    else if (k === 1) out.push(`  const value = input.repeat(count) + 'suffix-${i}'; // trailing note`);
    else if (k === 2) out.push('  /* a comment that');
    else if (k === 3) out.push('     spans two lines */');
    else if (k === 4) out.push(`  if (value.length > ${i * 3}) return \`long \${value.slice(0, 10)}\`;`);
    else if (k === 5) out.push('  const t = `a template');
    else if (k === 6) out.push('  over two lines`;');
    else if (k === 7) out.push(`  return value.trim() + "${i}";`);
    else out.push('}');
  }
  return out;
}

/** A markdown answer: a heading, paragraphs, a list and one fenced code block of `code` lines. */
export function answer(i: number, code: number): string {
  return [
    `## Step ${i}`,
    '',
    `This is paragraph one of answer ${i}. It explains what the code below does, in enough words to wrap at least once in an eighty-column terminal.`,
    '',
    '- the first point, with `inline code`',
    '- the second point, **bold** and *italic*',
    '',
    '```ts',
    ...codeLines(code, i),
    '```',
    '',
    'And a closing paragraph that says what to do next.',
  ].join('\n');
}

export interface CorpusItem {
  id: number;
  kind: 'user' | 'md';
  text: string;
}

/** About `lines` lines of transcript: answers with code blocks (every fourth a large one), between user messages. */
export function transcript(lines: number): CorpusItem[] {
  const out: CorpusItem[] = [];
  let total = 0;
  let id = 1;
  for (let i = 0; total < lines; i++) {
    out.push({ id: id++, kind: 'user', text: `question ${i}: please write step ${i}` });
    const a = answer(i, i % 4 === 0 ? 150 : 40);
    out.push({ id: id++, kind: 'md', text: a });
    total += 1 + a.split('\n').length;
  }
  return out;
}

/** `n` file paths spread over nested folders, like a mid-sized repository. */
export function filePaths(n: number): string[] {
  const exts = ['ts', 'tsx', 'md', 'json', 'css'];
  return Array.from({ length: n }, (_, i) => {
    const a = `pkg${i % 23}`;
    const b = `module${i % 71}`;
    return `${a}/src/${b}/file_${i}_${['alpha', 'beta', 'gamma', 'delta'][i % 4]}.${exts[i % exts.length]}`;
  });
}
