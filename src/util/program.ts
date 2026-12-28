import { accessSync, closeSync, constants, openSync, readSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join, resolve } from 'node:path';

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
  const file = files.find(mayRun) ?? files[0]!;
  const which = file === command ? 'it' : file;
  if (!mayRun(file)) return `${which} is not executable. Run chmod +x on it, or correct the server's command.`;
  const interpreter = interpreterOf(file);
  if (!interpreter || isKind(interpreter, 'isFile')) return undefined;
  return `${which} runs with ${interpreter}, which is not there. Install the server again, or correct its command.`;
}

/**
 * The program that the first line of a script (`#!/usr/bin/python3 -u`) names by its path. An upgrade of Python or Node
 * takes away the one that an installed server names, and of that the shell only says `Undefined error: 0`.
 */
function interpreterOf(file: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(file, 'r');
    const start = Buffer.alloc(512);
    const length = readSync(fd, start, 0, start.length, 0);
    const program = /^#![ \t]*(\S+)/.exec(start.toString('utf8', 0, length))?.[1];
    return program && isAbsolute(program) ? program : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function isKind(path: string, kind: 'isFile' | 'isDirectory'): boolean {
  try {
    return statSync(path)[kind]();
  } catch {
    return false;
  }
}

/** Whether `file` is a file that may be run. */
export function mayRun(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return isKind(file, 'isFile');
  } catch {
    return false;
  }
}
