import { dirname } from 'node:path';
import { tildify } from './format';

/** Why the file the owner asked for at `path` could not be written, as a sentence to show in place of Node's error. */
export function saveFailure(path: string, e: unknown): string {
  return `Couldn't save ${tildify(path)}: ${reason(path, e as NodeJS.ErrnoException)}`;
}

function reason(path: string, e: NodeJS.ErrnoException): string {
  const folder = tildify(dirname(path));
  switch (e.code) {
    case 'ENOENT':
      return `there is no folder ${folder}.`;
    case 'ENOTDIR':
      return `${folder} is not a folder.`;
    case 'EISDIR':
      return 'it is a folder. Add a file name.';
    case 'EACCES':
    case 'EPERM':
    case 'EROFS':
      return 'quail is not allowed to write there.';
    default:
      return e.message;
  }
}
