import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installedProgram } from '../sandbox';

/**
 * The user's editor command ($VISUAL, then $EDITOR, then vi). May carry arguments, e.g. "code --wait". vi is quail's
 * own, resolved with installedProgram so a `vi` a command left on PATH isn't the one that runs.
 */
export function editorCommand(env: NodeJS.ProcessEnv = process.env): string {
  return env.VISUAL?.trim() || env.EDITOR?.trim() || JSON.stringify(installedProgram('vi') ?? '/usr/bin/vi');
}

/**
 * Edit `text` in the user's editor and return the result (without the trailing newline editors add), or
 * undefined if the editor failed. The caller hands the terminal over first.
 */
export function editInEditor(text: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const dir = mkdtempSync(join(tmpdir(), 'quail-edit-'));
  const file = join(dir, 'message.md');
  try {
    writeFileSync(file, text);
    const r = spawnSync(`${editorCommand(env)} ${JSON.stringify(file)}`, { shell: true, stdio: 'inherit', env });
    if (r.error || r.status !== 0) return undefined;
    return readFileSync(file, 'utf8').replace(/\n$/, '');
  } catch {
    return undefined;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
