import { z } from 'zod';
import { join, QUAIL_SAID } from '../../autonomy/label';
import { thingSaid } from '../../keeper/earlier';
import type { InboxItem } from '../../keeper/types';
import { parseInbox } from '../../store/assistant';
import { getDb } from '../../store/db';
import { countOf } from '../../util/count';
import { headText, inOneLine, isBlank } from '../../util/text';
import { tellable } from '../leftout';
import { defineTool, type ToolContext, type ToolResult, traitsFor } from '../registry';
import { inItem, refused } from './records';

/**
 * What came in, as the keeper wrote it down, for a session of the assistant's (docs/superpowers/specs/
 * 2026-12-27-assistant/01-core.md, 9.3): one row, a thread, or the rows that have some words. Security-sensitive: each
 * row brings its label, the rows the model may not have are only counted, and what somebody wrote stands in an <item>.
 */

/** The most of a row's text that one look shows: a long mail is cut, and then says so. */
const LONGEST = 6000;
/** A thread is its newest mails, oldest first. */
const OF_THREAD = 8;
/** A search shows the start of each row it finds, the newest first. */
const FOUND = 10;
const START_OF_FOUND = 300;
/** How many rows a search reads, of which those the model may have are shown: so hidden ones don't crowd them out. */
const SEARCHED = 200;
const MOST_WORDS = 200;

/** That the owner read a mail elsewhere, or put it away, is a row of its thread too, from nobody and without a text. */
const THREAD = `SELECT * FROM inbox WHERE thread = ? AND kind NOT IN ('mail.read', 'mail.gone')
ORDER BY at DESC, id DESC LIMIT ${OF_THREAD}`;

/** Every word in the title or the text, in any case. `\` escapes the signs LIKE takes for any letters. */
const SEARCH = (words: number) =>
  `SELECT * FROM inbox WHERE kind NOT IN ('mail.read', 'mail.gone') AND ${Array.from(
    { length: words },
    () => "(title LIKE ? ESCAPE '\\' OR coalesce(body, '') LIKE ? ESCAPE '\\')",
  ).join(' AND ')} ORDER BY id DESC LIMIT ${SEARCHED}`;

const likeOf = (word: string): string => `%${word.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

const readable = (rows: readonly unknown[]): InboxItem[] => rows.flatMap((row) => parseInbox(row) ?? []);

/** One row as the model reads it: what code says it is, then what was written, which can be anybody's. */
function rowText(item: InboxItem, longest: number): string {
  const thread = item.thread ? `, thread ${JSON.stringify(inOneLine(item.thread))}` : '';
  const heading = `#${item.id}: ${thingSaid(item)}${thread}`;
  const body = item.body ?? '';
  const cut =
    body.length > longest ? `${headText(body, longest)}\n[cut: ${body.length - longest} more characters]` : body;
  const text = [`Subject: ${item.title}`, cut].filter((part) => part.trim()).join('\n\n');
  return `${heading}\n${inItem(text)}`;
}

/** The rows the model may have, with what each brings, and a line for those it may not. */
function shown(items: readonly InboxItem[], ctx: ToolContext, longest: number, none: string): ToolResult {
  const { told, leftOut } = tellable(items, ctx, 'row');
  const unread = items.length ? [] : [none];
  return {
    output: [...told.map((item) => rowText(item, longest)), ...leftOut, ...unread].join('\n\n'),
    summary: countOf(told.length, 'row'),
    brings: join(QUAIL_SAID, ...told.map(({ label }) => label)),
  };
}

function oneRow(id: number | undefined, ctx: ToolContext): ToolResult {
  if (id === undefined) return refused('id is required for action=item: the number inbox shows before a row.');
  const row = getDb().prepare('SELECT * FROM inbox WHERE id = ?').get(id);
  if (!row) return refused(`There is no row #${id} in the inbox.`, 'not found');
  const item = parseInbox(row);
  if (!item) return refused(`Quail can't read row #${id} of the inbox.`, 'unreadable');
  return shown([item], ctx, LONGEST, '');
}

function threadRows(thread: string | undefined, ctx: ToolContext): ToolResult {
  if (thread === undefined || isBlank(thread)) return refused('thread is required for action=thread.');
  const items = readable(getDb().prepare(THREAD).all(thread.trim())).reverse();
  return shown(items, ctx, LONGEST, `There is no thread ${JSON.stringify(headText(inOneLine(thread), 60))}.`);
}

function search(words: string | undefined, ctx: ToolContext): ToolResult {
  const each = (words ?? '').split(/\s+/).filter(Boolean);
  if (!each.length) return refused('words is required for action=search: what to look for.');
  if ((words ?? '').length > MOST_WORDS) return refused(`words is at most ${MOST_WORDS} characters.`);
  const values = each.flatMap((word) => [likeOf(word), likeOf(word)]);
  const rows = readable(
    getDb()
      .prepare(SEARCH(each.length))
      .all(...values),
  );
  // Rows the model may not have are left out without a word: a count would say which words are in them.
  const items = tellable(rows, ctx, 'row').told.slice(0, FOUND);
  return shown(items, ctx, START_OF_FOUND, 'Nothing in the inbox has those words.');
}

/**
 * The inbox of a background session. Each call only reads, so it runs without the owner, and brings the labels of the
 * rows it shows: a later act is judged by whose words those are.
 */
export const inboxTool = defineTool({
  name: 'inbox',
  description: [
    'Reads what came in: mails, messages and changes in the calendar, each with its number.',
    'action=item shows one whole (id), action=thread the last of a thread (thread), action=search the rows that have all of these words (words).',
  ].join(' '),
  schema: z.object({
    action: z.enum(['item', 'thread', 'search']),
    id: z.number().int().optional().describe('For item: the number of the row'),
    thread: z.string().optional().describe('For thread: the thread, as a row shows it'),
    words: z.string().optional().describe('For search: the words to look for'),
  }),
  risk: 'safe',
  traits: traitsFor({ planMode: 'hidden', readsOnly: () => true }),
  // A refusal is quail's words; what a row brings comes with the result.
  brings: () => QUAIL_SAID,
  label: (a) =>
    a.action === 'search' ? `search "${headText(a.words ?? '', 40)}"` : `${a.action} ${a.id ?? a.thread ?? ''}`,
  async run({ action, id, thread, words }, ctx) {
    if (action === 'item') return oneRow(id, ctx);
    if (action === 'thread') return threadRows(thread, ctx);
    return search(words, ctx);
  },
});
