import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';

/**
 * Why a program can't be started, looked up as the system will: undefined when `command` names a file that may be run.
 * Asked before the start, since quail starts programs through a shell (spawnGuarded), whose words for one that is
 * missing would only puzzle.
 */
export function startProblem(command: string, path = '/usr/bin:/bin', cwd = '.'): string | undefined {
  if (!isKind(cwd, 'isDirectory')) return `its folder ${cwd} does not exist`;
  const names = command.includes('/') ? [command] : path.split(delimiter).map((dir) => join(dir || '.', command));
  const files = names.map((name) => resolve(cwd, name)).filter((name) => isKind(name, 'isFile'));
  if (!files.length) return 'command not found';
  if (files.some(mayRun)) return undefined;
  const which = files[0] === command ? 'it' : files[0];
  return `${which} is not executable. Run chmod +x on it, or correct the server's command.`;
}

function isKind(path: string, kind: 'isFile' | 'isDirectory'): boolean {
  try {
    return statSync(path)[kind]();
  } catch {
    return false;
  }
}

function mayRun(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
