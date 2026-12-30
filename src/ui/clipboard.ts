import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir } from '../paths';
import { ensurePrivateDir } from '../privatefs';
import { trustedProgram } from '../sandbox';
import { osascriptBin } from '../util/osascript';

export { type CopyPick, codeBlocks, pickCopy } from '../interaction/copy';

/** Put text on the system clipboard (pbcopy on macOS, xclip elsewhere); false when neither is there. */
export function copyToClipboard(text: string): boolean {
  try {
    if (process.platform === 'darwin') execFileSync('/usr/bin/pbcopy', { input: text });
    else execFileSync(trustedProgram('xclip', process.cwd()), ['-selection', 'clipboard'], { input: text });
    return true;
  } catch {
    return false;
  }
}

/** What `/copy <arg>` does with the last answer: copy some text, list its code blocks, or explain why not. */
/**
 * Save the image on the clipboard (macOS) as a PNG and return its path, or undefined when the clipboard holds no
 * image. The path is typed into the input, where extractImages attaches it like a dragged-in file.
 */
export function pasteClipboardImage(dir = join(dataDir(), 'pastes')): string | undefined {
  const osascript = process.platform === 'darwin' ? osascriptBin() : undefined;
  if (!osascript) return undefined;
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
      osascript,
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
