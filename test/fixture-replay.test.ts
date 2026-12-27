import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { AgentEvent } from '../src/agent/events';

/**
 * Replay fixtures: recorded agent event streams under test/fixtures/desktop/v1/streams. The TypeScript reducer,
 * the protocol schemas and the Swift decoder all replay these same bytes, so they must agree on one wire format.
 *
 * - text-commit: a request, streamed text, and an assistant message equal to the deltas; the turn ends done.
 * - tool-read: a read_file call (safe risk) with its result, a second request, then the answer.
 * - edit-approval: an edit_file call (write risk) that waits for approval.requested and approval.answered.
 * - compaction: the context is compacted (compacting, then compacted with how full it was, 0.867 of the usable
 *   context), then a normal reply.
 * - compaction-unfinished: the same turn when the summary does not finish: compacting, no compacted, then the reply.
 * - escalation: the turn moves from the small model to a heavier one mid-turn (escalated), then replies.
 * - watchdog-discard: text, a discard notice (the watchdog retried), then fresh text; only the fresh text is the answer.
 * - plan: plan mode on (mode), a three-step plan with pending, in_progress and done steps, then text.
 * - interrupt: text, then the turn ends interrupted with no final assistant message.
 */

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const streamsDir = join(root, 'test', 'fixtures', 'desktop', 'v1', 'streams');
const script = join(root, 'scripts', 'replay-fixture.mjs');
const FIXTURE_COUNT = 10;

type Loose = Record<string, unknown>;
interface Frame {
  seq: number;
  event?: Loose;
  controller?: Loose;
}

const isStr = (v: unknown): boolean => typeof v === 'string';
const isNum = (v: unknown): boolean => typeof v === 'number';
const isRec = (v: unknown): boolean => typeof v === 'object' && v !== null && !Array.isArray(v);

/** One checker per AgentEvent type; the Record type makes tsc fail when a union member is missing. */
const EVENT_SHAPES: Record<AgentEvent['type'], (e: Loose) => boolean> = {
  thinking: (e) => isStr(e.text),
  text: (e) => isStr(e.text),
  assistant: (e) => isRec(e.message) && isRec(e.stats),
  tool_start: (e) => isStr(e.id) && isStr(e.name) && isStr(e.label),
  tool_end: (e) => isStr(e.id) && isStr(e.name) && isStr(e.label) && isRec(e.result) && isNum(e.ms),
  tool_draft: (e) => isStr(e.name) && (e.label === undefined || isStr(e.label)),
  reading: (e) => isNum(e.processed) && isNum(e.total),
  compacting: () => true,
  compacted: (e) => isNum(e.before),
  escalated: (e) => isStr(e.from) && isStr(e.to) && isStr(e.reason),
  spent: (e) => isStr(e.on) && (e.costUsd === undefined || isNum(e.costUsd)),
  checkpoint: () => true,
  tool_progress: (e) => isStr(e.id) && isStr(e.text),
  plan: (e) => Array.isArray(e.steps),
  mode: (e) => typeof e.planMode === 'boolean' && typeof e.auto === 'boolean',
  notice: (e) => isStr(e.text),
  request: (e) => isNum(e.promptTokens) && isNum(e.newTokens),
};

const RISKS = ['safe', 'network', 'write', 'exec'];
const CONTROLLER_SHAPES: Record<string, (c: Loose) => boolean> = {
  'turn.started': (c) => isStr(c.turnId) && isStr(c.input),
  'turn.ended': (c) => isStr(c.turnId) && ['done', 'interrupted', 'error'].includes(c.outcome as string),
  'approval.requested': (c) =>
    isStr(c.decisionId) &&
    isStr(c.tool) &&
    isStr(c.label) &&
    RISKS.includes(c.risk as string) &&
    isStr(c.preview) &&
    Array.isArray(c.choices),
  'approval.answered': (c) => isStr(c.decisionId) && isStr(c.answer),
};

function isAgentEvent(e: Loose): boolean {
  const type = e.type as AgentEvent['type'];
  if (!Object.hasOwn(EVENT_SHAPES, type)) return false;
  return EVENT_SHAPES[type](e);
}

function fixtureFiles(): string[] {
  return readdirSync(streamsDir)
    .filter((f) => f.endsWith('.jsonl'))
    .sort();
}

function readFrames(file: string): Frame[] {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Frame);
}

function runScript(args: string[]) {
  return spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
}

/** Text deltas after the last discard notice, concatenated: what the answer must be once the watchdog redid a step. */
function textAfterLastDiscard(frames: Frame[]): string {
  let start = 0;
  frames.forEach((f, i) => {
    if (f.event?.type === 'notice' && f.event.discard === true) start = i + 1;
  });
  return frames
    .slice(start)
    .filter((f) => f.event?.type === 'text')
    .map((f) => f.event?.text as string)
    .join('');
}

function finalAssistantContent(frames: Frame[]): unknown {
  const assistants = frames.filter((f) => f.event?.type === 'assistant');
  return (assistants.at(-1)?.event?.message as Loose | undefined)?.content;
}

describe('replay fixtures', () => {
  it('has exactly ten stream fixtures', () => {
    expect(fixtureFiles()).toHaveLength(FIXTURE_COUNT);
  });

  describe.each(fixtureFiles())('%s', (file) => {
    const path = join(streamsDir, file);
    const name = file.replace(/\.jsonl$/, '');

    it('parses every line and numbers seq from 1 without gaps', () => {
      const frames = readFrames(path);
      frames.forEach((f, i) => {
        expect(f.seq).toBe(i + 1);
      });
    });

    it('starts with turn.started and ends with turn.ended', () => {
      const frames = readFrames(path);
      expect(frames[0].controller?.kind).toBe('turn.started');
      expect(frames.at(-1)?.controller?.kind).toBe('turn.ended');
    });

    it('has only valid AgentEvent lines', () => {
      for (const f of readFrames(path)) {
        if (f.event) expect(isAgentEvent(f.event), `seq ${f.seq}`).toBe(true);
      }
    });

    it('has only known controller kinds', () => {
      for (const f of readFrames(path)) {
        if (!f.controller) continue;
        const kind = f.controller.kind as string;
        expect(Object.hasOwn(CONTROLLER_SHAPES, kind), `seq ${f.seq} kind ${kind}`).toBe(true);
        expect(CONTROLLER_SHAPES[kind](f.controller), `seq ${f.seq} ${kind}`).toBe(true);
      }
    });

    it('replays identically twice through the script', () => {
      const first = runScript(['--fixture', name, '--json']);
      const second = runScript(['--fixture', name, '--json']);
      expect(first.status).toBe(0);
      expect(second.status).toBe(0);
      expect(first.stdout).toBe(second.stdout);
      expect(first.stdout.trim().split('\n')).toHaveLength(readFrames(path).length);
    });

    it('uses no absolute paths outside /project/ and /tmp/', () => {
      const absolute = /"\/(?!project\/|tmp\/)[A-Za-z]/;
      const offending = readFileSync(path, 'utf8')
        .split('\n')
        .filter((line) => absolute.test(line));
      expect(offending).toEqual([]);
    });
  });

  it('text-commit: the final assistant message equals the text deltas', () => {
    const frames = readFrames(join(streamsDir, 'text-commit.jsonl'));
    expect(finalAssistantContent(frames)).toBe(textAfterLastDiscard(frames));
    expect(textAfterLastDiscard(frames)).not.toBe('');
  });

  it('watchdog-discard: the final assistant message equals only the text after the discard', () => {
    const frames = readFrames(join(streamsDir, 'watchdog-discard.jsonl'));
    expect(frames.some((f) => f.event?.type === 'notice' && f.event.discard === true)).toBe(true);
    expect(finalAssistantContent(frames)).toBe(textAfterLastDiscard(frames));
  });

  it('exits 1 and names the line when a seq gap is found', () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-replay-'));
    try {
      const file = join(dir, 'gap.jsonl');
      writeFileSync(
        file,
        [
          '{"seq":1,"controller":{"kind":"turn.started","turnId":"t1","input":"hi"}}',
          '{"seq":3,"controller":{"kind":"turn.ended","turnId":"t1","outcome":"done"}}',
          '',
        ].join('\n'),
      );
      const result = runScript(['--file', file]);
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/line 2/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
