import { existsSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { keptDir } from '../../paths';
import { ensurePrivateDir } from '../../privatefs';

/** Where the copies are that an Undo of this effect needs, whether there are any or not. */
export const keptFolder = (effect: number): string => join(keptDir(), String(effect));

/**
 * An empty folder for the copies an effect is about to need. An act happens once, so a folder that is there already is
 * of a row in a database that was replaced since, whose numbers began again. It is moved aside, not deleted: it can hold
 * the last copy of a file.
 */
export function makeKeptFolder(effect: number): string {
  const folder = keptFolder(effect);
  if (existsSync(folder)) renameSync(folder, `${folder}.before-${Date.now()}`);
  ensurePrivateDir(folder);
  return folder;
}
