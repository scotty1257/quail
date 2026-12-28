import { NotDone, type Performer } from '../effect';
import type { Kind } from '../kinds';
import { QUAILS_OWN } from './quail';

/**
 * For a kind whose performer isn't made yet. Its tool isn't there either, so nothing proposes one. A row of it that began
 * is a newer quail's, on the same database: this one can't look what came of it, and 'no' would say that nothing did.
 */
const notYet: Performer = {
  act: async () => {
    throw new NotDone("Quail can't do this yet.");
  },
  look: async () => 'unsure',
};

/** How each kind of effect is done. A new kind doesn't compile until it has its line here. */
const PERFORMERS: Record<Kind, Performer> = {
  ...QUAILS_OWN,
  'note.add': notYet,
  'reminder.add': notYet,
  'reminder.done': notYet,
  'event.add': notYet,
  'event.move': notYet,
  'event.invite': notYet,
  'mail.draft': notYet,
  'mail.file': notYet,
  'mail.label': notYet,
  'mail.send': notYet,
  'mail.sendFiles': notYet,
  'message.send': notYet,
  'file.write': notYet,
  'file.move': notYet,
  'command.run': notYet,
  'skill.run': notYet,
  'skill.finish': notYet,
  // For good: the owner starts a mission on its own page, and no tool proposes one.
  'mission.start': notYet,
};

/** Who does an effect of this kind. A row from another version can have a kind that isn't one: nobody does that. */
export function performerOf(kind: Kind): Performer {
  return Object.hasOwn(PERFORMERS, kind) ? PERFORMERS[kind] : notYet;
}
