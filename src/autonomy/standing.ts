import { inOneLine } from '../util/text';
import { type Call, named, toNobodyNamed, yours } from './decide';
import { TELLABLE } from './grant';
import { specOf } from './kinds';
import { others, unseenBy } from './label';
import { NUMBERS } from './numbers';
import { type GrantDraft, isNameable, offerFor } from './offer';

/** Real paths: ~/Quail, and the folders the owner chose to have tidied. */
export interface OwnPlaces {
  readonly files: string;
  readonly folders: readonly string[];
}

/** Whether one real path is below another. Goes by the letters alone, so a path with `..` in it is below nothing. */
function isBelow(path: string, folder: string): boolean {
  if (!folder.startsWith('/') || !path.startsWith(`${folder}/`)) return false;
  const parts = path.slice(folder.length + 1).split('/');
  return parts.every((part) => part !== '' && part !== '.' && part !== '..');
}

/** Whether quail may write files there by itself: in its own folder, and a mission also in one below that. */
function isOwnFolder({ scope, mission }: Pick<GrantDraft, 'scope' | 'mission'>, own: OwnPlaces): boolean {
  if (!scope.startsWith('folder:/')) return false;
  const folder = scope.slice('folder:'.length);
  return folder === own.files || (!!mission && isBelow(folder, own.files));
}

/**
 * Why there can be no standing yes for this, in a sentence for the owner; undefined when there can be. offerFor() says
 * whose words and whose data; this says where. A list, a calendar or a folder may be shared, and macOS does not tell, so
 * anything that carries a text goes by itself only into quail's own. A tick and a new time carry none, so they may be
 * allowed anywhere. A file carries all that is in it: it may be moved only inside a folder the owner chose for that.
 */
export function placeProblem(d: Pick<GrantDraft, 'kind' | 'scope' | 'mission'>, own: OwnPlaces): string | undefined {
  const ours = (what: string, prefix: string) =>
    d.scope === `${prefix}:${NUMBERS.own}`
      ? undefined
      : `Quail asks each time: it can't see who shares this ${what}. By itself it only writes in the ${what} ${NUMBERS.own}.`;
  if (d.kind === 'reminder.add') return ours('list', 'list');
  if (d.kind === 'event.add') return ours('calendar', 'calendar');
  // `notes` is quail's own list of notes, where there is no Mac.
  if (d.kind === 'note.add' && d.scope !== 'notes') return ours('folder', 'folder');
  if (d.kind === 'file.write' && !isOwnFolder(d, own))
    return 'Quail asks each time before it writes outside its own folder.';
  if (d.kind === 'file.move' && !own.folders.some((f) => d.scope === `folder:${f}`))
    return 'This folder is not one you chose to have tidied. Add it to assistant.folders first.';
  if ((d.kind === 'mail.file' || d.kind === 'mail.label') && !d.scope.startsWith('from:'))
    return 'Quail asks each time before it puts away mail from several people, or from someone it could not check.';
  return undefined;
}

/** Why this call can have no standing yes, in words for its card; undefined when offerFor() gives one. */
export function whyNoOffer(c: Call): string | undefined {
  if (offerFor(c, 0)) return undefined;
  if (specOf(c.kind)?.tier !== 'hold') return 'Quail always asks before this.';
  if (toNobodyNamed(c)) return "Quail always asks when it can't tell who would get this.";
  const stranger = [...others(c.control), ...others(c.content)].find((w) => !isNameable(w));
  if (stranger) return `Quail always asks when words from ${inOneLine(named(stranger))} led to it.`;
  const kept = unseenBy(c.content, c.recipients).find((k) => !TELLABLE.includes(k));
  return kept && `Quail always asks before it tells ${inOneLine(c.recipients.join(', '))} what is in ${yours(kept)}.`;
}
