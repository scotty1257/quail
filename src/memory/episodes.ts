import type { Message } from 'ollama';
import { isHarnessMessage } from '../agent/kind';
import type { StoredMessage } from '../agent/request';
import { splitInput, stripContext, typedWords } from '../attachments';
import { labelInChat } from '../autonomy/label';
import type { Config } from '../config';
import { jsonObjectIn } from '../llm/nearjson';
import { ftsQuery, getDb } from '../store/db';
import { chatCarries, completeFast } from '../util/llm';
import { looksSecret } from './secret';

/** What one conversation was about: one row per session, replaced as the session grows. */
export interface Episode {
  sessionId: string;
  title: string;
  summary: string;
  topics: string[];
  mode: string;
  cwd: string;
  at: number;
  /** What the conversation had read (LabelGuard.toSave), which its summary is made from; null when nothing says so. */
  label?: string | null;
}

/** Fewer user turns than this is a quick question, not a conversation worth recalling. */
const MIN_USER_TURNS = 3;

const episodePrompt = [
  'Summarise this conversation between a user and their assistant so the assistant can recall it later.',
  'title: a few words naming what it was about.',
  'summary: 2 to 4 sentences on what the user wanted and what was decided or done.',
  'topics: up to 6 single lowercase words someone might search for.',
  'Never include passwords, API keys, tokens or other secrets, nor where they are kept.',
].join('\n');

interface EpisodeSource {
  id: string;
  mode: string;
  cwd: string;
  messages: readonly Message[];
  /** What it has read (Episode.label). */
  label?: string;
  /** The session's model now (SessionJob.inUse). */
  model?: string;
  /** Whether the conversation holds money records (CaptureSource). */
  holdsMoney: boolean;
  /** Whether the owner deleted the conversation since (CaptureSource). */
  isDeleted?(): boolean;
}

/**
 * A user message as the summary reads it. Text that was piped in is only mentioned: read as the user speaking, a letter
 * that says "I am moving to Lisbon" would be recalled as the user's own move. The replies say what it was about. What a
 * command file or a briefing wrote is no different: only what was typed for it is the user speaking.
 */
function sentByUser(m: Message): string {
  if (typeof (m as StoredMessage).typedLine === 'string')
    return typedWords(m as StoredMessage) || '(asked for something that quail wrote out)';
  const { owned, input } = splitInput((m as StoredMessage).ownWords ?? stripContext(m.content));
  return input ? `${owned} (piped in text that is not shown here)`.trim() : owned;
}

const userTurns = (messages: readonly Message[]) =>
  messages.filter((m) => m.role === 'user' && !isHarnessMessage(m)).length;

/**
 * Summarise a conversation with the fast model and store it as the session's episode. Undefined (and nothing stored)
 * for a session under three user turns, a reply that isn't an episode, a summary that looks like it holds a secret, or
 * a conversation that was deleted while the model wrote. Nor for one with money records, since episodes are synced.
 */
export async function summariseEpisode(c: Config, s: EpisodeSource): Promise<Episode | undefined> {
  if (s.holdsMoney || userTurns(s.messages) < MIN_USER_TURNS) return;
  // Taken with the messages: a /clear while the model writes starts another conversation.
  const { label } = s;
  const transcript = s.messages
    .filter((m) => (m.role === 'user' && !isHarnessMessage(m)) || (m.role === 'assistant' && m.content))
    .map((m) =>
      m.role === 'user' ? `USER: ${sentByUser(m).slice(0, 1500)}` : `ASSISTANT: ${m.content.slice(0, 1500)}`,
    )
    .join('\n')
    .slice(-12000);
  const request = {
    temperature: 0.1,
    format: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        summary: { type: 'string' },
        topics: { type: 'array', items: { type: 'string' } },
      },
      required: ['title', 'summary', 'topics'],
    },
    messages: [
      { role: 'system', content: episodePrompt },
      { role: 'user', content: transcript },
    ],
  };
  let raw: unknown;
  try {
    // The replies can repeat all that the conversation read.
    const carries = chatCarries(c, labelInChat(label));
    raw = await completeFast(c, { ...request, carries }, { inUse: s.model, holdsMoney: s.holdsMoney });
  } catch {
    return;
  }
  const parsed = parseEpisode(raw);
  if (!parsed) return;
  if (looksSecret(`${parsed.title}\n${parsed.summary}`) || s.isDeleted?.() || s.holdsMoney) return;
  const episode: Episode = {
    sessionId: s.id,
    mode: s.mode,
    cwd: s.cwd,
    at: nextEpisodeTime(s.id, Date.now()),
    label,
    ...parsed,
  };
  storeEpisode(episode);
  return episode;
}

function parseEpisode(raw: unknown): Pick<Episode, 'title' | 'summary' | 'topics'> | undefined {
  if (typeof raw !== 'string') return;
  const j = jsonObjectIn(raw);
  if (typeof j?.title !== 'string' || typeof j.summary !== 'string' || !j.title.trim() || !j.summary.trim()) return;
  const topics = Array.isArray(j.topics)
    ? j.topics.filter((t): t is string => typeof t === 'string' && !!t.trim()).map((t) => t.trim().toLowerCase())
    : [];
  return { title: j.title.trim().slice(0, 120), summary: j.summary.trim().slice(0, 1200), topics: topics.slice(0, 6) };
}

/**
 * The `at` for a summary made now: `now`, but always after the session's stored one. Episodes from the cloud carry the
 * cloud's clock, so a Mac whose clock runs behind would otherwise write a newer summary that loses to an older one.
 */
export function nextEpisodeTime(sessionId: string, now: number): number {
  const row = getDb().prepare('SELECT at FROM episodes WHERE session_id = ?').get(sessionId) as
    | { at: number }
    | undefined;
  return row ? Math.max(now, row.at + 1) : now;
}

/**
 * Store an episode, replacing the session's earlier one, never a later one: sync sends and pulls episodes both ways,
 * and an old copy coming back must not undo a newer summary made on the other side. Nor one of the same time, which is
 * the same episode, and has lost its label when a quail that doesn't know labels kept it meanwhile. Sync applies remote
 * episodes through here too.
 */
export function storeEpisode(e: Episode): void {
  const db = getDb();
  db.exec('SAVEPOINT episode');
  try {
    const held = db.prepare('SELECT at FROM episodes WHERE session_id = ?').get(e.sessionId) as
      | { at: number }
      | undefined;
    if (held && held.at >= e.at) {
      db.exec('RELEASE episode');
      return;
    }
    db.prepare('DELETE FROM episodes WHERE session_id = ?').run(e.sessionId);
    db.prepare('DELETE FROM episodes_fts WHERE session_id = ?').run(e.sessionId);
    db.prepare(
      'INSERT INTO episodes (session_id, title, summary, topics, mode, cwd, at, label) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(e.sessionId, e.title, e.summary, JSON.stringify(e.topics), e.mode, e.cwd, e.at, e.label ?? null);
    db.prepare('INSERT INTO episodes_fts (session_id, title, summary, topics) VALUES (?, ?, ?, ?)').run(
      e.sessionId,
      e.title,
      e.summary,
      e.topics.join(' '),
    );
    db.exec('RELEASE episode');
  } catch (err) {
    db.exec('ROLLBACK TO episode; RELEASE episode');
    throw err;
  }
}

interface EpisodeRow {
  session_id: string;
  title: string;
  summary: string;
  topics: string;
  mode: string;
  cwd: string;
  at: number;
  label: string | null;
}

const toEpisode = (r: EpisodeRow): Episode => ({
  sessionId: r.session_id,
  title: r.title,
  summary: r.summary,
  topics: JSON.parse(r.topics) as string[],
  mode: r.mode,
  cwd: r.cwd,
  at: r.at,
  label: r.label,
});

/** Episodes matching free text in their title, summary or topics, best first. */
export function searchEpisodes(q: string, limit = 3): Episode[] {
  const fq = ftsQuery(q);
  if (!fq) return [];
  return (
    getDb()
      .prepare(
        `SELECT e.* FROM episodes_fts f JOIN episodes e ON e.session_id = f.session_id
         WHERE episodes_fts MATCH ? ORDER BY rank LIMIT ?`,
      )
      .all(fq, limit) as unknown as EpisodeRow[]
  ).map(toEpisode);
}

/** The newest episodes first. */
export function recentEpisodes(limit = 20): Episode[] {
  return (getDb().prepare('SELECT * FROM episodes ORDER BY at DESC LIMIT ?').all(limit) as unknown as EpisodeRow[]).map(
    toEpisode,
  );
}

/** Episodes stored at or after `at`, oldest first: what memory sync sends and serves. */
export function episodesSince(at: number, limit = 200): Episode[] {
  return (
    getDb()
      .prepare('SELECT * FROM episodes WHERE at >= ? ORDER BY at, session_id LIMIT ?')
      .all(at, limit) as unknown as EpisodeRow[]
  ).map(toEpisode);
}
