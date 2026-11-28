import { z } from 'zod';
import { recall, saveMemory } from '../memory';
import * as store from '../store/db';
import { defineTool } from './registry';

const when = (ms: number) =>
  new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });

/** The date alone: stable for a whole day, so it can sit in a cacheable system prompt. */
export function todayString(): string {
  return new Date().toLocaleDateString(undefined, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
}

export function nowString(): string {
  const d = new Date();
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return `${d.toLocaleDateString(undefined, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })}, ${d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })} (${tz})`;
}

/**
 * The reason a delete must be confirmed: deleting the user's own memories, notes or todos can't be undone, so it asks
 * even in auto mode and under an allow rule. Names the item (shortened) so the human sees what goes; an unknown id
 * still asks, naming the id.
 */
export function deleteReason(kind: 'memory' | 'note' | 'todo', id: number | undefined): string {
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
  async run() {
    return nowString();
  },
});

export const memoryTool = defineTool({
  name: 'memory',
  description:
    'Long-term memory about the user. action=save stores a lasting fact or preference (one short sentence). action=search finds saved facts. action=delete removes one by id.',
  schema: z.object({
    action: z.enum(['save', 'search', 'delete']),
    text: z.string().optional().describe('Fact to save, or search query'),
    id: z.number().optional().describe('Memory id for delete'),
  }),
  risk: 'safe',
  alwaysAsk: (a) => (a.action === 'delete' ? deleteReason('memory', a.id) : undefined),
  label: (a) => `${a.action}${a.text ? ` "${a.text}"` : ''}${a.id ? ` #${a.id}` : ''}`,
  async run({ action, text, id }, ctx) {
    if (action === 'save') {
      if (!text) return { output: 'text is required to save.', isError: true };
      const newId = await saveMemory(ctx.config, text);
      return { output: `Saved memory #${newId}.`, summary: 'saved' };
    }
    if (action === 'delete') {
      if (id === undefined) return { output: 'id is required to delete.', isError: true };
      return store.deleteMemory(id)
        ? { output: `Deleted memory #${id}.`, summary: 'deleted' }
        : { output: `No memory #${id}.`, isError: true };
    }
    const hits = text ? await recall(ctx.config, text) : store.allMemories(20);
    return {
      output: hits.map((m) => `#${m.id} (${when(m.created)}): ${m.text}`).join('\n') || 'Nothing found.',
      summary: `${hits.length} found`,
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
      summary: `${hits.length} notes`,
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
  alwaysAsk: (a) => (a.action === 'delete' ? deleteReason('todo', a.id) : undefined),
  label: (a) => `${a.action}${a.text ? ` "${a.text.slice(0, 40)}"` : ''}${a.id ? ` #${a.id}` : ''}`,
  async run({ action, text, due, id }) {
    if (action === 'add') {
      if (!text) return { output: 'text is required.', isError: true };
      return { output: `Added todo #${store.addTodo(text, due)}.`, summary: 'added' };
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
