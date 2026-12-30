import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Message, Tool } from 'ollama';
import { type DataKind, kindsIn, labelInChat } from '../autonomy/label';
import type { Mode } from '../config';
import { dataDir } from '../paths';

/**
 * A recorded session, replayable byte for byte: the system prompt and tool schemas as they were sent, and the
 * conversation with every assistant message (and its reasoning) exactly as the model produced it.
 */
export interface Fixture {
  version: 1;
  id: string;
  /** Where it came from: "live:<task>" or "session:<id>". */
  source: string;
  mode: Mode;
  /** The model that produced it (replays may use another). */
  model?: string;
  system: string;
  tools: Tool[];
  messages: Message[];
  /**
   * Whether the conversation holds the owner's money records (Session.holdsMoney): then it is only replayed on this Mac.
   * One saved without this counts as holding them (loadFixtures).
   */
  holdsMoney: boolean;
  /** Message indices where history was rewritten on purpose (compaction); prefix checks skip these seams. */
  compactions?: number[];
  /** What the owner's conversation had read (sessions.label), when it was made from one: some models may not have that. */
  label?: string;
}

/** The kinds of the owner's private data in a fixture. */
export const fixtureHolds = (f: Fixture): DataKind[] => kindsIn(labelInChat(f.label));

/** quail's install/repo root: the nearest folder above this module with quail's package.json. */
export function quailRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    try {
      if ((JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { name?: string }).name === 'quail')
        return dir;
    } catch {}
    dir = dirname(dir);
  }
  return process.cwd();
}

/** Fixtures and results that ship with quail (synthetic tasks, safe to commit). */
export const repoBenchDir = () => join(quailRoot(), 'bench');
/** Fixtures exported from your own sessions (private; never committed). */
export const userFixturesDir = () => join(dataDir(), 'bench', 'fixtures');

export function saveFixture(dir: string, f: Fixture): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${f.id}.json`);
  writeFileSync(file, JSON.stringify(f, null, 1) + '\n');
  return file;
}

export function loadFixtures(dir: string): Fixture[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as Fixture)
    .filter((f) => f.version === 1 && Array.isArray(f.messages))
    .map((f) => ({ ...f, holdsMoney: f.holdsMoney !== false }));
}

/** Indices of the assistant messages: each one is a request in the original session. */
export function requestPoints(f: Fixture): number[] {
  return f.messages.flatMap((m, i) => (m.role === 'assistant' ? [i] : []));
}
