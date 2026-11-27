import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';

export function sh(cwd: string, cmd: string, args: string[]): string {
  try {
    return execFileSync(cmd, args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    }).trim();
  } catch {
    return '';
  }
}

export function projectFiles(cwd: string): string[] {
  let files = sh(cwd, 'git', ['ls-files', '--cached', '--others', '--exclude-standard']).split('\n').filter(Boolean);
  if (!files.length) {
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
