import { z } from 'zod';
import { parseWhen } from '../apple';
import { nowString } from '../clock';
import { recall, saveMemory } from '../memory';
import { searchEpisodes } from '../memory/episodes';
import { looksSecret } from '../memory/secret';
import { NEVER_SAVED, WORTH_SAVING } from '../memory/worth';
import * as store from '../store/db';
import { countOf } from '../util/count';
import { defineTool, traitsFor } from './registry';

const when = (ms: number) =>
  new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });

/**
 * The reason a delete must be confirmed: deleting the user's own memories, notes or todos can't be undone, so it asks
 * even in auto mode and under an allow rule. Names the item (shortened) so the human sees what goes; an unknown id
 * still asks, naming the id.
 */
function deleteReason(kind: 'memory' | 'note' | 'todo', id: number | undefined): string {
  const text = id === undefined ? undefined : store.itemText(kind, id);
  if (text === undefined) return `delete ${kind} #${id ?? '?'}`;
  const short = text.length > 60 ? `${text.slice(0, 59).trimEnd()}…` : text;
  return `delete the ${kind} "${short}"`;
}

export const nowTool = defineTool({
  name: 'now',
  description: 'Get the current local date and time.',
  schema: z.object({}),
  risk: 'safe',
  traits: traitsFor({}),
  async run() {
    return nowString();
  },
});

export const memoryTool = defineTool({
  name: 'memory',
  // The save rule is the shared wording in src/memory/worth.ts, so the tool, the chat prompt and automatic capture
  // can't drift apart.
  description: `Long-term memory about the user. action=save stores one short sentence, only for something lasting the user told you about themselves (${WORTH_SAVING}) or asked you to remember; never ${NEVER_SAVED}. action=search finds saved facts and past conversations about the text. action=delete removes one by id.`,
  schema: z.object({
    action: z.enum(['save', 'search', 'delete']),
    text: z.string().optional().describe('Fact to save, or search query'),
    id: z.number().optional().describe('Memory id for delete'),
  }),
  risk: 'safe',
  traits: traitsFor({}),
  alwaysAsk: (a) => (a.action === 'delete' ? deleteReason('memory', a.id) : undefined),
  label: (a) => `${a.action}${a.text ? ` "${a.text}"` : ''}${a.id ? ` #${a.id}` : ''}`,
  async run({ action, text, id }, ctx) {
    if (action === 'save') {
      if (!text) return { output: 'text is required to save.', isError: true };
      // Memory is resent with every conversation and synced to the cloud, so a secret never goes in it.
      if (looksSecret(text)) {
        return {
          output: 'That looks like a password, key or token, which memory never keeps. Save where it is kept instead.',
          isError: true,
        };
      }
      const saved = await saveMemory(ctx.config, text, { source: 'tool' });
      return { output: `Saved memory #${saved.id}.`, summary: 'saved' };
    }
    if (action === 'delete') {
      if (id === undefined) return { output: 'id is required to delete.', isError: true };
      return store.deleteMemory(id)
        ? { output: `Deleted memory #${id}.`, summary: 'deleted' }
        : { output: `No memory #${id}.`, isError: true };
    }
    const hits = text ? await recall(ctx.config, text) : store.allMemories(20);
    const past = text ? searchEpisodes(text, 3) : [];
    const lines = hits.map((m) => `#${m.id} (${when(m.created)}): ${m.text}`);
    if (past.length) {
      lines.push('Past conversations:');
      for (const e of past) lines.push(`${e.sessionId.slice(0, 8)} (${when(e.at)}): ${e.title} — ${e.summary}`);
    }
    return {
      output: lines.join('\n') || 'Nothing found.',
      summary: `${hits.length} found${past.length ? `, ${past.length} past conversation${past.length === 1 ? '' : 's'}` : ''}`,
    };
  },
});

export const notesTool = defineTool({
  name: 'notes',
  description:
    "The user's notes. action=add saves a note, action=search finds notes (empty text lists recent ones), action=delete removes one by id.",
  schema: z.object({
    action: z.enum(['add', 'search', 'delete']),
    text: z.string().optional().describe('Note text, or search query'),
    id: z.number().optional(),
  }),
  risk: 'safe',
  traits: traitsFor({}),
  alwaysAsk: (a) => (a.action === 'delete' ? deleteReason('note', a.id) : undefined),
  label: (a) => `${a.action}${a.text ? ` "${a.text.slice(0, 40)}"` : ''}`,
  async run({ action, text, id }) {
    if (action === 'add') {
      if (!text) return { output: 'text is required.', isError: true };
      return { output: `Saved note #${store.addNote(text)}.`, summary: 'saved' };
    }
    if (action === 'delete') {
      if (id === undefined) return { output: 'id is required.', isError: true };
      return store.deleteNote(id)
        ? { output: `Deleted note #${id}.`, summary: 'deleted' }
        : { output: `No note #${id}.`, isError: true };
    }
    const hits = store.searchNotes(text ?? '');
    return {
      output: hits.map((n) => `#${n.id} (${when(n.created)}): ${n.text}`).join('\n') || 'No notes.',
      summary: countOf(hits.length, 'note'),
    };
  },
});

export const todosTool = defineTool({
  name: 'todos',
  description:
    "The user's todo list. action=add (text, optional due date YYYY-MM-DD), action=list, action=done (id), action=delete (id).",
  schema: z.object({
    action: z.enum(['add', 'list', 'done', 'delete']),
    text: z.string().optional(),
    due: z.string().optional().describe('YYYY-MM-DD'),
    id: z.number().optional(),
  }),
  risk: 'safe',
  traits: traitsFor({}),
  alwaysAsk: (a) => (a.action === 'delete' ? deleteReason('todo', a.id) : undefined),
  label: (a) => `${a.action}${a.text ? ` "${a.text.slice(0, 40)}"` : ''}${a.id ? ` #${a.id}` : ''}`,
  async run({ action, text, due, id }) {
    if (action === 'add') {
      if (!text) return { output: 'text is required.', isError: true };
      const day = due?.trim();
      // Due dates are sorted and compared with today as text, so anything but a real YYYY-MM-DD would sort last and
      // could never be compared ("tomorrow" stays "tomorrow" forever).
      if (day && !(/^\d{4}-\d{2}-\d{2}$/.test(day) && parseWhen(day)))
        return { output: `"${due}" isn't a date. Give due as YYYY-MM-DD, or leave it out.`, isError: true };
      return { output: `Added todo #${store.addTodo(text, day || undefined)}.`, summary: 'added' };
    }
    if (action === 'done' || action === 'delete') {
      if (id === undefined) return { output: 'id is required.', isError: true };
      const ok = action === 'done' ? store.completeTodo(id) : store.deleteTodo(id);
      return ok
        ? { output: `Todo #${id} ${action === 'done' ? 'completed' : 'deleted'}.`, summary: action }
        : { output: `No todo #${id}.`, isError: true };
    }
    const items = store.listTodos();
    return {
      output: items.map((t) => `#${t.id} ${t.text}${t.due ? ` (due ${t.due})` : ''}`).join('\n') || 'No open todos.',
      summary: `${items.length} open`,
    };
  },
});
