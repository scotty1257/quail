import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { StoredMessage } from '../src/agent/request';
import type { AgentEvent, Session } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import { createSession } from '../src/modes';
import { loadSessionById } from '../src/store/db';
import { FakeOllama } from './fake-ollama';
import { FakeOpenAI } from './fake-openai';

/**
 * A long message between models of different windows (#541): each gets as much of it as it has room for, whatever was
 * left out for another, and what one model was sent stays the same bytes for as long as the conversation goes on.
 */
const small = new FakeOpenAI('llama');
const middle = new FakeOpenAI('llama');
const large = new FakeOpenAI('llama');
const servers = { small, middle, large };
beforeAll(async () => {
  for (const server of Object.values(servers)) await server.start();
});
afterAll(() => {
  for (const server of Object.values(servers)) server.close();
  setProviders(DEFAULT_PROVIDERS);
});
beforeEach(() => {
  const at = (server: FakeOpenAI) => ({ baseUrl: `${server.base}/v1`, apiKey: 'k' });
  for (const server of Object.values(servers)) {
    server.reset();
    server.responder = (body) => (isSummary(body) ? { content: SUMMARY } : undefined);
  }
  Object.assign(small, { window: 32768 });
  Object.assign(middle, { window: 49152 });
  Object.assign(large, { window: 131072 });
  setProviders({ ...DEFAULT_PROVIDERS, small: at(small), middle: at(middle), large: at(large) });
});

type Sent = { role: string; content: string }[];
const sentIn = (body: unknown) => (body as { messages: Sent }).messages;
const lastTo = (server: FakeOpenAI): Sent => sentIn(server.requests.at(-1));
const isSummary = (body: unknown) => /^(\[compaction\]|<earlier_turns>)/.test(String(sentIn(body).at(-1)?.content));
const summaries = () => Object.values(servers).flatMap((s) => (s.requests as unknown[]).filter(isSummary));
const SUMMARY = JSON.stringify({ task: 'the log', constraints: [], decisions: [], files: [], progress: 'read' });

/** Prose of about `tokens` tokens as the fake servers count them. */
const prose = (tokens: number) => `OPENING ${'lorem ipsum '.repeat(Math.floor(tokens / 3))}CLOSING`;
const LONG = `what went wrong? ${prose(60000)}`;

const contexts = { default: 32768, 'small/m': 32768, 'small/twin': 32768, 'middle/m': 49152, 'large/m': 131072 };
function open(
  patch: Partial<Config> = {},
  o: { mode?: 'chat' | 'code'; id?: string; model?: string; cwd?: string } = {},
) {
  const config: Config = {
    ...structuredClone(DEFAULTS),
    grounding: 'off',
    checkpoints: false,
    context: contexts,
    local: { ...DEFAULTS.local, start: false },
    checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false, stuckNudge: false },
    models: { ...DEFAULTS.models, code: 'small/m', chat: 'small/m', heavy: '', fast: 'small/m' },
    ...patch,
  };
  const cwd = o.cwd ?? mkdtempSync(join(tmpdir(), 'quail-window-'));
  const messages = o.id ? loadSessionById(o.id)?.messages : undefined;
  return createSession({ config, mode: o.mode ?? 'chat', cwd, model: o.model ?? 'small/m', id: o.id, messages });
}

async function run(s: Session, input: string, model = s.model) {
  s.model = model;
  const evs: AgentEvent[] = [];
  for await (const e of s.run(input, { signal: new AbortController().signal, approve: async () => 'yes' })) evs.push(e);
  return evs;
}
const leftOut = (evs: AgentEvent[]) => evs.filter((e) => e.type === 'notice' && /left out the middle/.test(e.text));
const holdsAll = (sent: Sent) => sent.some((m) => m.content?.includes(LONG));
/** What a model got of the long message. */
const partOf = (sent: Sent) => sent.find((m) => m.content?.includes('what went wrong?'))?.content ?? '';

describe('a long message, shortened for a small model', () => {
  it('is whole for a large one and the same bytes again for the small one, in any order', async () => {
    const s = open();
    expect(leftOut(await run(s, LONG))).toHaveLength(1);
    const bySmall = lastTo(small);
    expect(holdsAll(bySmall)).toBe(false);
    await run(s, 'and now?', 'large/m');
    const byLarge = lastTo(large);
    expect(holdsAll(byLarge)).toBe(true);
    expect(leftOut(await run(s, 'and then?', 'small/m'))).toEqual([]);
    expect(lastTo(small).slice(0, bySmall.length)).toEqual(bySmall);
    await run(s, 'thanks', 'large/m');
    expect(lastTo(large).slice(0, byLarge.length)).toEqual(byLarge);
    expect(summaries()).toEqual([]);
    expect(s.conversation.view.messages[0].content).toContain(LONG);
  });

  it('is the same for each of them after the conversation is opened again', async () => {
    const s = open();
    await run(s, LONG);
    const bySmall = lastTo(small);
    await run(s, 'and now?', 'large/m');
    const byLarge = lastTo(large);
    s.close();
    const again = open({}, { id: s.id, cwd: s.cwd });
    expect(again.conversation.view.messages).toHaveLength(4);
    await run(again, 'back', 'small/m');
    expect(lastTo(small).slice(0, bySmall.length)).toEqual(bySmall);
    await run(again, 'and back', 'large/m');
    expect(lastTo(large).slice(0, byLarge.length)).toEqual(byLarge);
  });

  it('goes to one between the two with as much of it as fits, and says so', async () => {
    const s = open();
    await run(s, LONG);
    const bySmall = partOf(lastTo(small));
    expect(leftOut(await run(s, 'and now?', 'middle/m'))).toHaveLength(1);
    expect(middle.refused).toBe(0);
    const byMiddle = lastTo(middle);
    expect(holdsAll(byMiddle)).toBe(false);
    expect(partOf(byMiddle).length).toBeGreaterThan(bySmall.length * 1.3);
    expect(leftOut(await run(s, 'thanks'))).toEqual([]);
    expect(lastTo(middle).slice(0, byMiddle.length)).toEqual(byMiddle);
    expect(summaries()).toEqual([]);
  });

  it('is shortened again, not summarized, for a small one that has less room after a turn with a large one', async () => {
    const s = open();
    await run(s, LONG);
    await run(s, `look at this too: ${prose(9000)}`, 'large/m');
    await run(s, 'and now?', 'small/m');
    expect(summaries()).toEqual([]);
    expect(small.refused).toBe(1); // the first message only
    expect(partOf(lastTo(small))).not.toBe('');
    expect(s.conversation.view.messages[0].content).toContain(LONG);
  });

  it('is summarized whole by /compact right after the switch to a large one', async () => {
    const s = open({ compaction: { ...DEFAULTS.compaction, target: 0.01 } });
    await run(s, LONG);
    await run(s, 'and then?');
    s.model = 'large/m';
    expect(await s.compact()).toBe('compacted');
    expect(large.requests).toHaveLength(1);
    expect(holdsAll(lastTo(large))).toBe(true);
  });

  it('counts for the context meter as the model that has the conversation gets it', async () => {
    const s = open();
    await run(s, LONG);
    const bySmall = s.lastPromptTokens;
    s.model = 'large/m';
    expect(s.lastPromptTokens).toBeGreaterThan(50_000);
    s.model = 'small/m';
    expect(s.lastPromptTokens).toBe(bySmall);
  });
});

describe('a long message that went to a large model first', () => {
  it('is shortened for a small one, not summarized, and each keeps the bytes it got', async () => {
    const s = open();
    expect(leftOut(await run(s, LONG, 'large/m'))).toEqual([]);
    const byLarge = lastTo(large);
    expect(leftOut(await run(s, 'and now?', 'small/m'))).toHaveLength(1);
    expect(small.refused).toBe(0);
    const bySmall = lastTo(small);
    expect(partOf(bySmall)).toContain('CLOSING');
    expect(leftOut(await run(s, 'and then?', 'large/m'))).toEqual([]);
    expect(lastTo(large).slice(0, byLarge.length)).toEqual(byLarge);
    expect(holdsAll(lastTo(large))).toBe(true);
    expect(leftOut(await run(s, 'thanks', 'small/m'))).toEqual([]);
    expect(lastTo(small).slice(0, bySmall.length)).toEqual(bySmall);
    expect(summaries()).toEqual([]);
    expect(s.conversation.view.messages[0].content).toContain(LONG);
  });

  it('is the only one cut, so a small one that answered before it keeps the bytes it got', async () => {
    const s = open();
    const reply = Array.from({ length: 600 }, (_, i) => `Fact ${i * 7919} is about ${i * i}.`).join('\n');
    small.script = [{ content: reply }];
    await run(s, 'hello');
    const bySmall = lastTo(small);
    await run(s, LONG, 'large/m');
    expect(leftOut(await run(s, 'and now?', 'small/m'))).toHaveLength(1);
    expect(lastTo(small).slice(0, bySmall.length)).toEqual(bySmall);
    expect(lastTo(small)[bySmall.length].content).toBe(reply);
    expect(small.refused).toBe(0);
    expect(summaries()).toEqual([]);
  });

  it('is summarized with the rest when it is not longer than the small one has room for', async () => {
    const s = open();
    for (const part of ['one', 'two', 'three', 'four']) await run(s, `${part}: ${prose(12000)}`, 'large/m');
    expect(leftOut(await run(s, 'and now?', 'small/m'))).toEqual([]);
    expect(summaries()).not.toEqual([]);
  });
});

describe('a small and a large model taking turns after a long message', () => {
  /** A text of about `tokens` tokens that doesn't repeat itself, as a reply or a file. */
  const facts = (tokens: number, seed: number) =>
    Array.from({ length: Math.ceil(tokens / 6.5) }, (_, i) => `Fact ${(i + seed) * 7919} is ${i * i + seed}.`).join(
      '\n',
    );
  let made = 0;
  /** A turn in which the model reads `reads` files of `size` tokens and answers in `reply` tokens. */
  async function visit(
    s: Session,
    name: 'small' | 'large',
    text: string,
    o: { reply: number; reads?: number; size?: number },
  ) {
    const steps = Array.from({ length: o.reads ?? 0 }, () => {
      const path = `f${++made}.txt`;
      writeFileSync(join(s.cwd, path), facts(o.size ?? 0, made * 100));
      return { tool_calls: [{ function: { name: 'read_file', arguments: { path } } }] };
    });
    servers[name].script = [...steps, { content: facts(o.reply, ++made) }];
    const from = servers[name].requests.length;
    const evs = await run(s, text, `${name}/m`);
    return {
      evs,
      sent: (servers[name].requests as unknown[])
        .slice(from)
        .filter((r) => !isSummary(r))
        .map(sentIn),
    };
  }
  const startsWith = (sent: Sent, before: Sent) =>
    JSON.stringify(sent.slice(0, before.length)) === JSON.stringify(before);

  it.each([
    ['800', 800, 2],
    ['2,500', 2500, 1],
  ])(
    'keeps what the small one got for some visits, also after a cut, with replies of %s tokens',
    async (_, reply, least) => {
      const s = open();
      await visit(s, 'large', LONG, { reply });
      let before: Sent | undefined;
      const kept: boolean[] = [];
      const seen: number[] = [];
      let notices = 0;
      for (let i = 0; i < 9; i++) {
        const { evs, sent } = await visit(s, 'small', `more ${i}`, { reply });
        if (before) kept.push(startsWith(sent[0], before));
        if (before) notices += leftOut(evs).length;
        seen.push(partOf(sent[0]).length);
        before = sent[0];
        await visit(s, 'large', `and ${i}`, { reply });
      }
      const runs = kept
        .map((k) => (k ? 'k' : '|'))
        .join('')
        .split('|');
      for (const visits of runs.slice(0, -1)) expect(visits.length, kept.join()).toBeGreaterThanOrEqual(least);
      expect(notices).toBe(kept.filter((k) => !k).length);
      expect(Math.min(...seen)).toBeGreaterThan(35_000);
      expect(small.refused).toBe(0);
      expect(summaries()).toEqual([]);
    },
  );

  it('is summarized from the cache when the owner stays with the small one until its window is full', async () => {
    const s = open({}, { mode: 'code' });
    await visit(s, 'large', LONG, { reply: 300 });
    for (let i = 0; !summaries().length && i < 9; i++) await visit(s, 'small', `more ${i}`, { reply: 3000 });
    const [asked] = summaries().map(sentIn);
    expect(asked.at(-1)?.content).toMatch(/^\[compaction\]/); // not the turns as text, cut to half the room
    expect(small.refused).toBe(0);
  });

  it('keeps the message through visits with tool steps', async () => {
    const s = open({}, { mode: 'code' });
    const o = { reply: 300, reads: 2, size: 300 };
    await visit(s, 'large', LONG, o);
    for (let i = 0; i < 5; i++) {
      await visit(s, 'small', `more ${i}`, o);
      await visit(s, 'large', `and ${i}`, o);
    }
    expect(summaries()).toEqual([]);
    expect(partOf(lastTo(small)).length).toBeGreaterThan(35_000);
  });

  it('cuts no result of the turn that runs, however much the small one reads', async () => {
    const s = open({}, { mode: 'code' });
    await visit(s, 'large', LONG, { reply: 300 });
    for (const [i, size] of [1500, 3000].entries()) {
      for (const step of (await visit(s, 'small', `more ${i}`, { reply: 300, reads: 3, size })).sent) {
        const turn = step.slice(step.findLastIndex((m) => m.role === 'user' && m.content.includes(`more ${i}`)));
        expect(turn.filter((m) => /characters left out …\]/.test(m.content ?? ''))).toEqual([]);
      }
      await visit(s, 'large', `and ${i}`, { reply: 300 });
    }
  });
});

describe('a turn handed to a heavy model', () => {
  const heavyIs = (heavy: string): Partial<Config> => ({
    escalateAfter: 3,
    escalation: 'handover',
    models: { ...DEFAULTS.models, code: 'small/m', chat: 'small/m', heavy, fast: 'small/m' },
  });
  const failures = Array.from({ length: 3 }, (_, i) => ({
    tool_calls: [{ function: { name: 'read_file', arguments: { path: `missing${i}.txt` } } }],
  }));

  it('goes with the whole message when the heavy one has room, and comes back to the same bytes', async () => {
    const s = open(heavyIs('large/m'), { mode: 'code' });
    await run(s, LONG);
    small.script = [...failures];
    await run(s, 'look into it');
    expect(holdsAll(lastTo(large))).toBe(true);
    const bySmall = lastTo(small);
    await run(s, 'thanks');
    expect(s.model).toBe('small/m');
    expect(lastTo(small).slice(0, bySmall.length)).toEqual(bySmall);
    expect(summaries()).toEqual([]);
  });

  it('goes with less of it, not with a summary, when the heavy one is the smaller', async () => {
    const s = open(heavyIs('small/heavy'), { mode: 'code', model: 'middle/m' });
    await run(s, LONG);
    const byMiddle = lastTo(middle);
    middle.script = [...failures];
    const evs = await run(s, 'look into it');
    expect(evs.some((e) => e.type === 'escalated')).toBe(true);
    const byHeavy = small.requests.find((r) => (r as { model?: string }).model === 'heavy');
    expect(partOf(sentIn(byHeavy)).length).toBeLessThan(partOf(byMiddle).length);
    await run(s, 'thanks', 'middle/m');
    expect(lastTo(middle).slice(0, byMiddle.length)).toEqual(byMiddle);
    expect(summaries()).toEqual([]);
  });

  it.each<[string, 'middle' | 'large', string[]]>([
    ['was shortened in an earlier turn', 'middle', [LONG, prose(3000), 'look into it']],
    ['was shortened in this turn', 'middle', [LONG]],
    ['was whole until then', 'large', [LONG, 'look into it']],
    ['came whole in this turn', 'large', [LONG]],
  ])('says once that a message is too long which %s', async (_, name, inputs) => {
    const s = open(heavyIs('small/heavy'), { mode: 'code', model: `${name}/m` });
    for (const input of inputs.slice(0, -1)) await run(s, input);
    servers[name].script = [...failures];
    const evs = await run(s, inputs.at(-1) ?? '');
    expect(evs.some((e) => e.type === 'escalated')).toBe(true);
    expect(leftOut(evs)).toHaveLength(1);
    const before = lastTo(servers[name]);
    await run(s, 'thanks', `${name}/m`);
    expect(lastTo(servers[name]).slice(0, before.length)).toEqual(before);
    expect(summaries()).toEqual([]);
  });

  it('goes on with what the heavy one got in an earlier turn while that fits', async () => {
    const s = open(heavyIs('small/heavy'), { mode: 'code', model: 'large/m' });
    await run(s, LONG);
    const byHeavy: Sent[] = [];
    const answer = Array.from({ length: 900 }, (_, i) => `Fact ${i * 7919} is ${i * i}.`).join('\n');
    for (const input of ['look into it', 'and again']) {
      large.script = [{ content: answer }, ...failures];
      await run(s, 'tell me more', 'large/m');
      const evs = await run(s, input, 'large/m');
      expect(evs.some((e) => e.type === 'escalated')).toBe(true);
      expect(leftOut(evs)).toHaveLength(byHeavy.length ? 0 : 1);
      byHeavy.push(lastTo(small));
    }
    for (const [i, sent] of byHeavy.slice(1).entries()) expect(sent.slice(0, byHeavy[i].length)).toEqual(byHeavy[i]);
    expect(summaries()).toEqual([]);
  });
});

describe('a summary asked of Ollama, which cuts a request that is too long without a word', () => {
  const ollama = new FakeOllama();
  beforeAll(() => ollama.start());
  afterAll(() => ollama.close());
  beforeEach(() => {
    ollama.reset();
    ollama.window = 32768;
    ollama.responder = (body) => (isSummary(body) ? { content: SUMMARY } : undefined);
  });
  const facts = (tokens: number, seed: number) =>
    Array.from({ length: tokens }, (_, i) => `Fact ${(i + seed) * 7919} is ${i * i + seed}.`)
      .join('\n')
      .slice(0, tokens * 4);
  const on = (model: string, messages?: StoredMessage[], window = 32768) =>
    createSession({
      config: {
        ...structuredClone(DEFAULTS),
        host: ollama.host,
        grounding: 'off',
        checkpoints: false,
        context: { default: window },
        local: { ...DEFAULTS.local, start: false },
        models: { ...DEFAULTS.models, code: model, chat: model, heavy: '', fast: model },
      },
      mode: 'chat',
      cwd: mkdtempSync(join(tmpdir(), 'quail-window-')),
      model,
      messages,
    });
  const asked = () => ollama.requests.filter(isSummary);

  it('has the start of a conversation it has not counted, also when that is a third longer than estimated', async () => {
    ollama.tokensOf = (text) => Math.ceil(text.length / 3.075); // quail estimates 4.1 characters a token
    const s = on('dense', [
      { role: 'user', kind: 'owner', content: `OPENING ${facts(5600, 1)}` },
      { role: 'assistant', content: facts(5600, 2) },
      { role: 'user', kind: 'owner', content: facts(5600, 3) },
      { role: 'assistant', content: facts(5600, 4) },
    ]);
    await run(s, 'and now?');
    expect(asked()).toHaveLength(1);
    expect(JSON.stringify(asked()[0].messages)).toContain('OPENING');
    expect(ollama.cut.every((n) => n === 0)).toBe(true);
  });

  it('has it in a large window too, where an estimate is off by more tokens', async () => {
    const said = [1, 2, 3, 4, 5, 6].map((n): StoredMessage => {
      const content = `PART${n} ${facts(18000, n)}`;
      return n % 2 ? { role: 'user', kind: 'owner', content } : { role: 'assistant', content };
    });
    const s = on('dense', said, 131072);
    s.config.context = { default: 131072, larger: 262144 };
    ollama.window = 262144;
    await run(s, 'one', 'larger');
    ollama.window = 131072;
    ollama.tokensOf = (text) => Math.ceil(text.length / 3.28);
    await run(s, 'and now?', 'dense');
    expect(asked()).toHaveLength(1);
    expect(JSON.stringify(asked()[0].messages)).toContain('PART1');
    expect(ollama.cut.every((n) => n === 0)).toBe(true);
  });

  it('still comes from the cache when it counted the conversation itself', async () => {
    const s = on('counted');
    ollama.script = [{ content: facts(3000, 2) }, { content: facts(9500, 3) }];
    await run(s, `OPENING ${facts(9000, 1)}`);
    await run(s, 'go on');
    await run(s, 'and now?');
    expect(asked()).toHaveLength(1);
    expect(asked()[0].messages.at(-1)?.content).toMatch(/^\[compaction\]/);
    expect(ollama.cut.every((n) => n === 0)).toBe(true);
  });

  /** A conversation of six messages that quail estimates at about `tokens`. */
  const reopened = (tokens: number) =>
    [1, 2, 3, 4, 5, 6].map((n): StoredMessage => {
      const content = `PART${n} ${facts(Math.floor((tokens / 6) * 1.025), n)}`;
      return n % 2 ? { role: 'user', kind: 'owner', content } : { role: 'assistant', content };
    });

  it.each([
    [32768, 19000, 2.4],
    [131072, 115000, 3.4],
  ])('is made when a reopened conversation turns out longer than a window of %i', async (window, tokens, density) => {
    ollama.window = window;
    ollama.tokensOf = (text) => Math.ceil(text.length / density); // quail estimates 4.1 characters a token
    const s = on(`reopened-${window}`, reopened(tokens), window);
    const evs = await run(s, 'and now?');
    expect(ollama.cut.every((n) => n === 0)).toBe(true);
    expect(JSON.stringify(asked()[0].messages)).toContain('PART1');
    expect(evs.filter((e) => e.type === 'notice').map((e) => e.text)[0]).toContain(
      `longer than reopened-${window}'s context window (${window.toLocaleString('en-US')} tokens) — making room`,
    );
    expect(evs.some((e) => e.type === 'assistant')).toBe(true);
    expect(s.conversation.view.messages.at(-1)?.content).toBe('done');
  });

  it('is made when Ollama adds an old memory error from its log to the refusal', async () => {
    const said =
      'request (40000 tokens) exceeds the available context size (32768 tokens), try increasing it\nggml_metal: failed to allocate buffer';
    let refusals = 0;
    ollama.responder = (body) => {
      if (isSummary(body)) return { content: SUMMARY };
      return refusals++ ? undefined : { error: { status: 400, message: said } };
    };
    const s = on('logged', reopened(19000));
    const evs = await run(s, 'and now?');
    expect(evs.some((e) => e.type === 'notice' && /making room and trying again/.test(e.text))).toBe(true);
    expect(s.conversation.view.messages.at(-1)?.content).toBe('done');
  });

  it('is not made when a reopened conversation fits, however near the window it is', async () => {
    ollama.window = 131072;
    const s = on('fits', reopened(115000), 131072);
    await run(s, 'and now?');
    expect(ollama.requests).toHaveLength(1);
    expect(ollama.refused).toBe(0);
  });
});
