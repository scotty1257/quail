import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentEvent, Session } from '../src/agent/session';
import { type Config, DEFAULTS, type Mode } from '../src/config';
import { savedConversation } from '../src/interaction/lifecycle';
import { setProviders } from '../src/llm/providers';
import * as store from '../src/store/db';
import type { Reply } from './fake-ollama';
import type { FakeOpenAI } from './fake-openai';

/** Sessions on fake servers, for the tests about the reasoning a hosted model gets back. */

export const CLAUDE = 'openrouter/anthropic/claude-opus-5.6';
export const GPT = 'openrouter/openai/gpt-6';
export const LOCAL = 'local/magpie';

export interface SessionOptions {
  model?: string;
  mode?: Mode;
  patch?: Partial<Config>;
  /** Opens this saved conversation again, as /resume does. */
  saved?: string;
}

/** A session on `servers`, in a folder of its own with twelve small files. */
export async function sessionOn(
  servers: { router: FakeOpenAI; llama?: FakeOpenAI },
  o: SessionOptions = {},
): Promise<Session> {
  const { createSession } = await import('../src/modes');
  const { model = CLAUDE, mode = 'code' } = o;
  const config: Config = {
    ...structuredClone(DEFAULTS),
    grounding: 'off',
    checkpoints: false,
    escalateAfter: 0,
    checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false },
    local: { ...DEFAULTS.local, start: false },
    models: { ...DEFAULTS.models, chat: model, code: model, work: model, heavy: '', fast: model, embed: '' },
    ...o.patch,
  };
  config.providers = {
    openrouter: { baseUrl: `${servers.router.base}/v1`, apiKey: 'k' },
    ...(servers.llama ? { local: { kind: 'llama-server', baseUrl: `${servers.llama.base}/v1` } } : {}),
  };
  setProviders(config.providers);
  const saved = o.saved === undefined ? undefined : store.loadSession(o.saved);
  const cwd = saved?.cwd ?? mkdtempSync(join(tmpdir(), 'quail-own-project-'));
  for (let i = 0; i < 12; i++) writeFileSync(join(cwd, `${i}.txt`), `alpha ${i}\n`);
  const s = createSession({ config, mode, cwd, model, ...savedConversation(saved) });
  s.hostedRetryMs = 1;
  return s;
}

/** The events of a turn; it throws what the turn throws. */
export async function run(s: Session, text: string): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const e of s.run(text, { signal: new AbortController().signal, approve: async () => 'yes' }))
    events.push(e);
  return events;
}

/** The notices of a turn, and the error that ended it, if one did. */
export async function told(s: Session, text: string): Promise<string[]> {
  const said: string[] = [];
  try {
    for (const e of await run(s, text)) if (e.type === 'notice') said.push(e.text);
  } catch (e) {
    said.push(`ERROR ${(e as Error).message}`);
  }
  return said;
}

/** A reply that reasoned about `words`, signed as Claude signs it. */
export const thought = (words: string, reply: Reply = {}, signature = `signed-${words}`): Reply => ({
  reasoningDetails: [
    [{ type: 'reasoning.text', text: `${words} `, format: 'anthropic-claude-v1', index: 0 }],
    [{ type: 'reasoning.text', signature, format: 'anthropic-claude-v1', index: 0 }],
  ],
  ...reply,
});

/** What `thought(words)` is once it is joined. */
export const whole = (words: string) => [
  { type: 'reasoning.text', text: `${words} `, format: 'anthropic-claude-v1', index: 0, signature: `signed-${words}` },
];

export const call = (name: string, args: Record<string, unknown> = {}): Reply => ({
  tool_calls: [{ function: { name, arguments: args } }],
});

let reads = 0;
/** Reads another file each time: quail stops a call that repeats. */
export const read = (): Reply => call('read_file', { path: `${reads++ % 12}.txt` });

/** A text of `count` different words. */
export const words = (count: number, word = 'word') => Array.from({ length: count }, (_, i) => `${word}${i}`).join(' ');

export type Sent = { role: string; content: unknown; reasoning_details?: { signature?: string }[] };
export const messagesOf = (request: Record<string, unknown>) => request.messages as Sent[];

/** What each request to `fake` carried of the reasoning, by the words of it. */
export const carriedBy = (fake: FakeOpenAI) =>
  fake.requests.map((r) =>
    messagesOf(r).flatMap((m) => m.reasoning_details?.map((d) => d.signature?.replace('signed-', '')) ?? []),
  );

/** Whether each request starts with the bytes of the one before it. */
export const extending = (fake: FakeOpenAI) => {
  const sent = fake.requests.map((r) => [r.tools, ...messagesOf(r)].map((m) => JSON.stringify(m)));
  return sent.slice(1).map((now, i) => sent[i].every((m, k) => m === now[k]));
};

/** Claude's refusal as OpenRouter passes it on. */
export const BOUND = {
  status: 400,
  message: 'Provider returned error',
  metadata: { raw: '{"error":{"message":"messages.1.content.0: The block is bound to a different conversation"}}' },
};
