import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '../src/agent/session';
import { forkSession, resumeSession, switchMode } from '../src/interaction/lifecycle';
import { resetCalibrationCache } from '../src/llm/calibration';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import * as store from '../src/store/db';
import type { Reply } from './fake-ollama';
import { FakeOpenAI } from './fake-openai';
import { CLAUDE, GPT, LOCAL, messagesOf, read, sessionOn, told, words } from './reasoning-session';

/**
 * Conversations at random, by seed, on a server as strict about its reasoning as Claude: it takes a piece back only
 * unchanged, on the model that wrote it, after the same tools and messages, and with none missing between two others.
 */

const router = new FakeOpenAI('openai');
const llama = new FakeOpenAI('llama');
beforeAll(async () => {
  vi.stubEnv('QUAIL_DB', join(mkdtempSync(join(tmpdir(), 'quail-fuzz-')), 't.db'));
  await Promise.all([router.start(), llama.start()]);
});
beforeEach(() => {
  vi.stubEnv('QUAIL_DATA_DIR', mkdtempSync(join(tmpdir(), 'quail-fuzz-data-')));
  resetCalibrationCache();
});
afterAll(() => {
  router.close();
  llama.close();
  store.closeDb();
  setProviders(DEFAULT_PROVIDERS);
  vi.unstubAllEnvs();
  resetCalibrationCache();
});

/** Numbers from 0 to 1, the same ones for the same seed (mulberry32). */
function randomFrom(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** What a piece was written after, and the pieces that request had. */
interface Written {
  model: unknown;
  before: string;
  others: number[];
  details: string;
}

/** Claude's check of each request, in `wrong`, and the pieces of the last one in `had`. */
class StrictServer {
  readonly wrong: string[] = [];
  had: number[] = [];
  private readonly written: Written[] = [];
  constructor(private readonly random: () => number) {}

  /** The start of a request up to its message `end`, as the check compares it: parsed, and without any reasoning. */
  private start(body: Record<string, unknown>, end?: number): string {
    const bare = messagesOf(body).slice(0, end);
    return JSON.stringify([body.tools, bare.map((m) => ({ ...m, reasoning_details: undefined }))]);
  }

  check(body: Record<string, unknown>) {
    this.had = [];
    for (const [at, m] of messagesOf(body).entries()) {
      const [first] = m.reasoning_details ?? [];
      if (!first) continue;
      const id = Number(first.signature?.split(':')[1]);
      const piece = this.written[id];
      if (piece.details !== JSON.stringify(m.reasoning_details)) this.wrong.push(`${id} was changed`);
      if (piece.model !== body.model) this.wrong.push(`${id} went to ${body.model}`);
      if (piece.before !== this.start(body, at)) this.wrong.push(`something before ${id} was changed`);
      const newest = piece.others.slice(piece.others.length - this.had.length);
      if (newest.join() !== this.had.join()) this.wrong.push(`${id} knew ${piece.others}, not ${this.had}`);
      this.had.push(id);
    }
  }

  /** `reply` with reasoning of one to three entries, streamed in pieces that may split a character. */
  reasoned(body: Record<string, unknown>, reply: Reply): Reply {
    const id = this.written.length;
    const details = Array.from({ length: 1 + Math.floor(this.random() * 3) }, (_, index) => {
      const text = `thought ${id} é😀 `.repeat(1 + Math.floor(this.random() * 20));
      return { type: 'reasoning.text', format: 'anthropic-claude-v1', index, text, signature: `s:${id}:${index}` };
    });
    this.written.push({
      model: body.model,
      before: this.start(body),
      others: this.had,
      details: JSON.stringify(details),
    });
    const pieces = details.flatMap(({ text, signature, ...d }) => {
      const cut = Math.floor(this.random() * text.length);
      return [[{ ...d, text: text.slice(0, cut) }], [{ ...d, text: text.slice(cut) }], [{ ...d, signature }]];
    });
    return { ...reply, reasoningDetails: pieces };
  }
}

/** Twelve things an owner may do with a conversation, by `seed`; what the server found wrong, and what was lost. */
async function conversation(seed: number, window: number): Promise<{ wrong: string[]; carried: number }> {
  const random = randomFrom(seed);
  const pick = <T>(...of: T[]): T => of[Math.floor(random() * of.length)];
  const server = new StrictServer(random);
  let carried = 0;
  let same = false; // nothing was done since the last request that changes what came before it
  let steps = 0;
  let next: Reply | undefined;
  router.reset();
  router.responder = (body) => {
    const before = server.had;
    server.check(body);
    carried += server.had.length;
    if (same && window > 100_000 && server.had.length < before.length)
      server.wrong.push(`lost ${before.length - server.had.length} of ${before.length}`);
    if (body.response_format) return { content: '{"task":"t","progress":"p","digests":[]}' };
    same = true;
    const failing = next;
    next = undefined;
    const working = steps++ < 6 && random() < 0.7;
    const reply = failing ?? (working ? read() : { content: words(1 + Math.floor(random() * 300)) });
    return random() < 0.8 ? server.reasoned(body, reply) : reply;
  };
  llama.responder = (body) => {
    if (JSON.stringify(body).includes('reasoning_details')) server.wrong.push('a local model got some');
    return { content: body.response_format ? '{"task":"t","progress":"p"}' : 'local' };
  };
  const replay = { default: pick('preserve' as const, 'drop' as const) };
  let s = await sessionOn({ router, llama }, { patch: { context: { default: window }, reasoning: { replay } } });
  const ask = async (text: string) => {
    steps = 0;
    server.wrong.push(...(await told(s, text)).filter((said) => said.startsWith('ERROR')));
  };
  const opened = (reopened: Session) => {
    s = reopened;
    s.hostedRetryMs = 1;
  };
  const changes: (() => unknown)[] = [
    () => s.compact(),
    () => s.trimToolOutput(1),
    () => opened(switchMode(s, pick('chat' as const, 'code' as const, 'work' as const))),
    () => opened(resumeSession(s, store.loadSession(s.savedId!)!)),
    () => opened(forkSession(s, s.conversation.view.messages.length)),
    () => {
      s.model = pick(CLAUDE, GPT, LOCAL);
    },
    () => {
      const asked = s.conversation.view.messages.flatMap((m, at) => (m.role === 'user' ? [at] : []));
      s.cutTo(pick(...asked), { resending: true });
    },
  ];
  await ask('first');
  for (let i = 0; i < 12; i++) {
    if (random() < 0.4) {
      same = false;
      await pick(...changes)();
    } else if (random() < 0.2) next = pick<Reply>({ content: '' }, { content: 'cut', doneReason: 'length' });
    await ask(`question ${i} é😀`);
  }
  return { wrong: server.wrong, carried };
}

describe('a conversation in which anything may happen', () => {
  it.each([
    [1, 200_000],
    [2, 24_000],
    [3, 200_000],
    [4, 24_000],
  ])(
    'never sends a piece that Claude would refuse, nor loses one for nothing: seed %i, window %i',
    async (seed, size) => {
      const { wrong, carried } = await conversation(seed, size);
      expect(wrong).toEqual([]);
      expect(carried).toBeGreaterThan(40);
    },
  );
});
