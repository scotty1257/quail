import { basename } from 'node:path';
import type { Config } from '../config';
import { drawsHere, missingParts } from '../images/server';
import { GUIDE } from '../images/serverprocess';
import { surface } from '../util/surface';
import type { Check } from './check';

const name = 'Pictures';
/** The program and the model's five files. */
const PARTS = 6;

/**
 * Whether quail can draw on this Mac: the server and the model's files. Undefined where it doesn't draw itself. Not
 * being set up is no problem, as pictures are optional, but when some of the files are there every drawing fails for
 * the others, so that is a warning.
 */
export function picturesCheck(
  config: Config,
  at = surface(),
  platform: NodeJS.Platform = process.platform,
): Check | undefined {
  if (at === 'web' || !drawsHere(config, platform)) return undefined;
  const missing = missingParts(config.images);
  if (missing.length === 0)
    return { name, status: 'ok', detail: `drawn on this Mac · ${basename(config.images.model)}` };
  if (missing.length === PARTS) return { name, status: 'ok', detail: `not set up — ${GUIDE}` };
  const others = missing.length > 1 ? ` and ${missing.length - 1} more of its files are` : ' is';
  return { name, status: 'warn', detail: `nothing can be drawn: ${missing[0]}${others} missing`, fix: GUIDE };
}
