import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { Frame } from '../src/interaction/blocks';
import { replay } from '../src/interaction/reduce';

/**
 * Golden transcripts: what the TypeScript reducer makes of each replay fixture stream. The Mac app's Swift reducer
 * (macos/QuailApp, QuailStore) replays the same streams and must produce these same files, so the terminal and the
 * app draw one transcript from one stream. After an intended change to the reducer, regenerate them with
 * `UPDATE_TRANSCRIPTS=1 npx vitest run test/desktop-transcripts.test.ts` and port the change to Swift.
 */

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const fixtures = join(root, 'test', 'fixtures', 'desktop', 'v1');
const streamsDir = join(fixtures, 'streams');
const transcriptsDir = join(fixtures, 'transcripts');

/** Keys sorted at every level, so a golden file changes only when the transcript does. */
function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, v]) => [k, sortKeys(v)]),
  );
}

function transcriptOf(stream: string): string {
  const frames = readFileSync(join(streamsDir, stream), 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Frame);
  // requestSeq is the reducer's own note of where a request began: no row shows it, so it is no part of a transcript.
  const { requestSeq: _requestSeq, ...transcript } = replay(frames);
  return `${JSON.stringify(sortKeys(transcript), null, 2)}\n`;
}

const streams = readdirSync(streamsDir)
  .filter((f) => f.endsWith('.jsonl'))
  .sort();

describe('golden transcripts for the Mac app', () => {
  if (process.env.UPDATE_TRANSCRIPTS === '1') {
    mkdirSync(transcriptsDir, { recursive: true });
    for (const stream of streams)
      writeFileSync(join(transcriptsDir, stream.replace('.jsonl', '.json')), transcriptOf(stream));
  }

  it('has one golden transcript per stream and no others', () => {
    const goldens = readdirSync(transcriptsDir).sort();
    expect(goldens).toEqual(streams.map((s) => s.replace('.jsonl', '.json')));
  });

  it.each(streams)('matches the reducer for %s', (stream) => {
    const golden = readFileSync(join(transcriptsDir, stream.replace('.jsonl', '.json')), 'utf8');
    expect(golden).toBe(transcriptOf(stream));
  });
});
