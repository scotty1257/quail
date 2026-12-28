import { z } from 'zod';
import { looksSecret } from '../../memory/secret';
import { sameWording } from '../../memory/similar';
import { addTodo, deleteTodo, getDb, inTransaction, setTodoDone, todoById } from '../../store/db';
import { activeRecords, addRecord } from '../../store/memory';
import { plainLine, writtenOut } from '../../util/text';
import { type EffectRow, NotDone, type Performer, type Receipt } from '../effect';
import { join } from '../label';

/**
 * What quail does in its own database: to-dos and what it remembers. The change and the row that says `done` are written
 * together, so there is nothing to look for after a crash: had it happened, the row would say so.
 */

/** A performer for a kind that is done inside the transaction which writes `done`. */
const inside = (does: (e: EffectRow) => Receipt, undo?: Performer['undo']): Performer => ({
  inside: does,
  act: async () => {
    throw new NotDone('Quail does this in its own records, or not at all.');
  },
  look: async () => 'no',
  undo,
});

/** The arguments the tool was called with. effect() has checked them, so one that is missing is a row nobody should do. */
function argsOf<T>(shape: z.ZodType<T>, e: EffectRow): T {
  const { success, data } = shape.safeParse(e.args);
  if (!success) throw new NotDone("Quail can't read what it was to do.");
  return data;
}

/** What the receipt keeps for Undo. */
function refOf<T>(shape: z.ZodType<T>, e: EffectRow): T {
  const { success, data } = shape.safeParse(e.receipt?.ref);
  if (!success) throw new Error("Quail can't read what it did.");
  return data;
}

/**
 * Refuses a text with characters that nobody can see. A card leaves them out, and they can carry a whole sentence past
 * the owner into what goes along with every conversation, or hide a password from looksSecret(). Half a character is
 * among them: SQLite keeps another in its place, so Undo would take the to-do for one that the owner changed.
 */
function refuseUnseen(text: string): void {
  if (writtenOut(text, { prose: true }) === text.replaceAll('\r\n', '\n')) return;
  throw new NotDone(
    "It holds characters that nobody can see, so quail didn't write it down. Type it yourself if you want it.",
  );
}

const ADD_TODO = z.object({ text: z.string().trim().min(1), due: z.string().trim().optional() });
const ADDED_TODO = z.object({ id: z.int(), text: z.string(), due: z.string().nullable() });

const todoAdd = inside(
  (e) => {
    const { text, due } = argsOf(ADD_TODO, e);
    refuseUnseen(`${text}\n${due ?? ''}`);
    // A small model fills in an argument it doesn't use with "".
    const id = addTodo(text, due || undefined);
    // Whose words it holds, and that quail added it: TODOS_FOR_CHAT keeps it out of the chats by these.
    getDb()
      .prepare('UPDATE todos SET label = ?, effect = ? WHERE id = ?')
      .run(JSON.stringify(join(e.control, e.content)), e.id, id);
    return {
      text: `Added to your to-dos: ${plainLine(text)}${due ? ` (due ${plainLine(due)})` : ''}.`,
      ref: { id, text, due: due || null },
    };
  },
  async (e) => {
    const was = refOf(ADDED_TODO, e);
    return inTransaction(() => {
      const todo = todoById(was.id);
      if (!todo) return 'undone'; // it is gone already
      if (todo.done || todo.text !== was.text || todo.due !== was.due) return 'changed';
      deleteTodo(was.id);
      return 'undone';
    });
  },
);

const TICK_OFF = z.object({ id: z.int() });
const TICKED_OFF = z.object({ id: z.int(), text: z.string() });

const todoDone = inside(
  (e) => {
    const { id } = argsOf(TICK_OFF, e);
    const todo = todoById(id);
    if (!todo) throw new NotDone("It isn't on the list any more.");
    if (todo.done) throw new NotDone('It is ticked off already.');
    setTodoDone(id, true);
    return { text: `Ticked off: ${plainLine(todo.text)}.`, ref: { id, text: todo.text } };
  },
  async (e) => {
    const was = refOf(TICKED_OFF, e);
    return inTransaction(() => {
      // Deleted since: there is nothing to put back.
      if (todoById(was.id)?.text !== was.text) return 'changed';
      setTodoDone(was.id, false); // which does nothing to one that is open again
      return 'undone';
    });
  },
);

const SAVE_MEMORY = z.object({ text: z.string().trim().min(1) });

/**
 * Remembers one fact, as the owner read it on the card. No model compares it with what is remembered or sorts it, as the
 * memory tool does (rememberFact): that would take a request in the middle of a transaction.
 */
const memorySave = inside((e) => {
  const { text } = argsOf(SAVE_MEMORY, e);
  refuseUnseen(text);
  // It is sent with every conversation and synced to the cloud. effect() asks this too; here is the last chance.
  if (looksSecret(text)) throw new NotDone('It looks like a password, key or token, which memory never keeps.');
  const known = activeRecords().find((m) => sameWording(text, m.text));
  if (known) return { text: `Quail remembered this already: ${plainLine(known.text)}`, ref: { id: known.id } };
  return { text: `Remembered: ${plainLine(text)}`, ref: { id: addRecord({ text, source: 'tool' }).id } };
});

/** The kinds that change only quail's own database. */
export const QUAILS_OWN = {
  'todo.add': todoAdd,
  'todo.done': todoDone,
  'memory.save': memorySave,
} as const;
