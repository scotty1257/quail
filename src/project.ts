import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';

/**
 * Room for git's output. execFileSync's default is 1 MiB: a repository whose file names pass that made the call throw,
 * the error was swallowed, and the file list fell back to a walk that ignores .gitignore (#299).
 */
const SH_MAX_BUFFER = 256 * 1024 * 1024;

export function sh(cwd: string, cmd: string, args: string[], trim = true): string {
  try {
    const out = execFileSync(cmd, args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
      maxBuffer: SH_MAX_BUFFER,
    });
    return trim ? out.trim() : out;
  } catch {
    return '';
  }
}

/** Whether `cwd` is inside a git work tree (false when git is missing or the folder isn't a repo). */
export function insideGitWorkTree(cwd: string): boolean {
  return sh(cwd, 'git', ['rev-parse', '--is-inside-work-tree']) === 'true';
}

/**
 * The files of the project, named as they are on disk. `-z` ends each name with a NUL and stops git quoting: without it
 * git prints "lib/caf\303\251.ts" (octal escapes in quotes) for any name with a non-ASCII character, a quote or a tab,
 * which is no file at all (#252).
 */
export function projectFiles(cwd: string): string[] {
  let files = sh(cwd, 'git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], false)
    .split('\0')
    .filter(Boolean);
  // Inside a repository an empty or failed listing stays empty: the walk below can't tell ignored files from the rest.
  if (!files.length && !insideGitWorkTree(cwd)) {
    try {
      files = readdirSync(cwd, { recursive: true, encoding: 'utf8' })
        .filter((f) => !/(^|\/)(node_modules|\.git|dist|build|\.venv|__pycache__)(\/|$)/.test(f))
        .slice(0, 2000);
    } catch {
      return [];
    }
  }
  return files;
}
