import type { ReactNode } from 'react';
import { inOneLine } from '../../../src/util/text';
import { homeOf, tildePath } from '../terminal/attach';

/** A folder's path as a hint: the home folder is ~, as the terminal's bar writes it, and the title is the whole path. */
export function FolderPath({ path }: { path: string }): ReactNode {
  return <span title={inOneLine(path)}>{inOneLine(tildePath(path, homeOf(path)))}</span>;
}
