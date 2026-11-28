import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir } from '../paths';
import { ensurePrivateDir } from '../privatefs';

/** Fenced code blocks in a Markdown answer, in order. */
export function codeBlocks(md: string): { lang: string; code: string }[] {
  return [...md.matchAll(/```([^\n`]*)\n([\s\S]*?)```/g)].map((m) => ({
    lang: m[1].trim(),
    code: m[2].replace(/\n$/, ''),
  }));
}

/** Put text on the system clipboard (pbcopy on macOS, xclip elsewhere); false when neither is there. */
export function copyToClipboard(text: string): boolean {
  try {
    const cmd = process.platform === 'darwin' ? ['pbcopy', []] : ['xclip', ['-selection', 'clipboard']];
    execFileSync(cmd[0] as string, cmd[1] as string[], { input: text });
    return true;
  } catch {
    return false;
  }
}

/** What `/copy <arg>` does with the last answer: copy some text, list its code blocks, or explain why not. */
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

/**
 * Save the image on the clipboard (macOS) as a PNG and return its path, or undefined when the clipboard holds no
 * image. The path is typed into the input, where extractImages attaches it like a dragged-in file.
 */
export function pasteClipboardImage(dir = join(dataDir(), 'pastes')): string | undefined {
  if (process.platform !== 'darwin') return undefined;
  try {
    ensurePrivateDir(dir);
    // Pastes are only needed while the conversation that used them is fresh: keep a week.
    for (const f of readdirSync(dir)) {
      const p = join(dir, f);
      if (Date.now() - statSync(p).mtimeMs > 7 * 86_400_000) rmSync(p, { force: true });
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const file = join(dir, `paste-${stamp}.png`);
    execFileSync(
      'osascript',
      [
        '-e',
        `set f to open for access (POSIX file "${file}") with write permission`,
        '-e',
        'try',
        '-e',
        'write (the clipboard as «class PNGf») to f',
        '-e',
        'end try',
        '-e',
        'close access f',
      ],
      { stdio: 'ignore', timeout: 5000 },
    );
    if (!existsSync(file) || statSync(file).size === 0) {
      rmSync(file, { force: true });
      return undefined;
    }
    return file;
  } catch {
    return undefined;
  }
}
