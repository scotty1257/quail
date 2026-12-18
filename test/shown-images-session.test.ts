import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from 'ollama';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Conversation } from '../src/agent/conversation';
import { canonicalMessage, shownImages } from '../src/agent/request';
import type { AgentEvent, Session } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { projectEvent } from '../src/engine/host';
import { decodeFrame } from '../src/engine/protocol';
import type { Block, Frame } from '../src/interaction/blocks';
import { EMPTY_TRANSCRIPT } from '../src/interaction/blocks';
import { readShownImages } from '../src/interaction/images';
import { reduce } from '../src/interaction/reduce';
import { replayFrames } from '../src/interaction/replay';
import * as store from '../src/store/db';
import { defineTool, type ShownImage } from '../src/tools/registry';
import { replayItems } from '../src/ui/transcript';
import { FakeOllama } from './fake-ollama';

/**
 * A result that shows the user pictures, through the whole engine: the model reads the text and nothing else, while
 * the paths reach the transcript, the hub frame, the saved conversation and the conversation reopened from its save.
 */
const fake = new FakeOllama();
const CWD = mkdtempSync(join(tmpdir(), 'quail-shown-images-'));
const IMAGES: ShownImage[] = [{ path: join(CWD, '.quail', 'images', '2026-12-18-0a1b2c3d.png'), mime: 'image/png' }];

beforeAll(async () => {
  process.env.QUAIL_DB = join(process.env.QUAIL_DATA_DIR ?? '', 'shown-images-session.db');
  await fake.start();
});
afterAll(async () => {
  await fake.close();
});
beforeEach(() => fake.reset());

async function chat(): Promise<Session> {
  const { createSession } = await import('../src/modes');
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    memory: { ...DEFAULTS.memory, capture: 'off' },
    models: { ...DEFAULTS.models, chat: 'small', fast: 'small', heavy: 'small' },
  };
  const s = await createSession({ config, mode: 'chat', cwd: CWD, model: 'small' });
  s.tools.push(
    defineTool({
      name: 'paint',
      description: 'Makes a picture.',
      schema: z.object({}),
      risk: 'safe',
      label: () => '',
      run: async () => ({ output: 'Made one picture.', summary: 'made 1', shownImages: IMAGES }),
    }),
  );
  return s;
}

async function askForPicture() {
  const s = await chat();
  fake.script = [{ tool_calls: [{ function: { name: 'paint', arguments: {} } }] }, { content: 'Here it is.' }];
  const events: AgentEvent[] = [];
  for await (const ev of s.run('paint', { signal: new AbortController().signal, approve: async () => 'yes' }))
    events.push(ev);
  return { s, events };
}

const toolEnd = (events: AgentEvent[]) => {
  const end = events.find((e) => e.type === 'tool_end');
  if (end?.type !== 'tool_end') throw new Error('no tool_end');
  return end;
};

const blocksOf = (messages: Message[], tools: Session['tools']): Block[] =>
  replayFrames(messages, tools)
    .map((item, k) => ({ seq: k + 1, ...item.body }) as Frame)
    .reduce(reduce, EMPTY_TRANSCRIPT).blocks;

describe('a result with shown images', () => {
  it('reaches the model as the text alone', async () => {
    const { s } = await askForPicture();
    const sent = fake.requests[1].messages.at(-1);
    expect(sent).toEqual({ role: 'tool', content: 'Made one picture.', tool_name: 'paint' });
    expect(JSON.stringify(fake.requests[1])).not.toContain('shownImages');
    const stored = s.conversation.view.messages.find((m) => m.role === 'tool') as Message;
    expect(shownImages(stored)).toEqual(IMAGES);
    expect(Object.keys(canonicalMessage(stored))).toEqual(['role', 'content', 'tool_name']);
  });

  it('is on the tool_end event and the reduced tool row', async () => {
    const { events } = await askForPicture();
    expect(toolEnd(events).result.shownImages).toEqual(IMAGES);
    const state = events.reduce((st, event, i) => reduce(st, { seq: i + 1, event } as Frame), EMPTY_TRANSCRIPT);
    expect(state.blocks.find((b) => b.kind === 'tool')).toMatchObject({ kind: 'tool', shownImages: IMAGES });
  });

  it('crosses the hub in a tool_end frame, which decodes', async () => {
    const { events } = await askForPicture();
    const event = projectEvent(toolEnd(events));
    const line = JSON.stringify({ kind: 'event', sessionId: 's1', seq: 3, turnId: 't1', at: 1, event });
    const decoded = decodeFrame(line);
    expect(decoded.ok, JSON.stringify(decoded)).toBe(true);
    expect(JSON.parse(line).event.result.shownImages).toEqual(IMAGES);
  });

  it('is refused by the frame schema when an entry has an unknown mime or key', () => {
    const frame = (shown: unknown) =>
      JSON.stringify({
        kind: 'event',
        sessionId: 's1',
        seq: 3,
        turnId: 't1',
        at: 1,
        event: {
          type: 'tool_end',
          id: 'c',
          name: 'paint',
          label: '',
          ms: 1,
          result: { output: 'x', shownImages: shown },
        },
      });
    expect(decodeFrame(frame(IMAGES)).ok).toBe(true);
    expect(decodeFrame(frame([{ path: '/a.svg', mime: 'image/svg+xml' }])).ok).toBe(false);
    expect(decodeFrame(frame([{ path: '/a.png', mime: 'image/png', extra: 1 }])).ok).toBe(false);
  });

  it('is saved and shown again when the conversation is reopened, in the page and the terminal', async () => {
    const { s } = await askForPicture();
    s.save();
    const saved = store.loadSession(s.id);
    if (!saved) throw new Error('the conversation was not saved');
    const tool = saved.messages.find((m) => m.role === 'tool') as Message;
    expect(shownImages(tool)).toEqual(IMAGES);

    const row = blocksOf(saved.messages, s.tools).find((b) => b.kind === 'tool');
    expect(row).toMatchObject({ kind: 'tool', name: 'paint', summary: 'earlier', shownImages: IMAGES });

    const item = replayItems(
      { conversation: Conversation.load({ messages: saved.messages }), tools: s.tools },
      80,
    ).find((i) => i.kind === 'tool');
    expect(item).toMatchObject({ kind: 'tool', result: { output: '', summary: 'earlier', shownImages: IMAGES } });
  });
});

describe('a call that failed', () => {
  it('shows no images and saves none', async () => {
    const s = await chat();
    s.tools.push(
      defineTool({
        name: 'lost',
        description: 'Fails, with a picture attached.',
        schema: z.object({}),
        risk: 'safe',
        label: () => '',
        run: async () => ({ output: 'Nope.', isError: true, summary: 'failed', shownImages: IMAGES }),
      }),
    );
    fake.script = [{ tool_calls: [{ function: { name: 'lost', arguments: {} } }] }, { content: 'Failed.' }];
    const events: AgentEvent[] = [];
    for await (const ev of s.run('go', { signal: new AbortController().signal, approve: async () => 'yes' }))
      events.push(ev);
    expect(toolEnd(events).result.shownImages).toBeUndefined();
    const stored = s.conversation.view.messages.find((m) => m.role === 'tool') as Message;
    expect(shownImages(stored)).toBeUndefined();
  });
});

describe('readShownImages', () => {
  it('keeps well-formed entries and drops malformed ones', () => {
    expect(readShownImages(IMAGES)).toEqual(IMAGES);
    expect(readShownImages([{ path: 3 }])).toBeUndefined();
    expect(readShownImages([{ path: '/a.png', mime: 'image/svg+xml' }])).toBeUndefined();
    expect(readShownImages([{ path: '/a.png', mime: 'image/png', extra: 1 }])).toBeUndefined();
    expect(readShownImages([{ path: '/a.png', mime: 'image/png' }, { path: 3 }])).toEqual([
      { path: '/a.png', mime: 'image/png' },
    ]);
    expect(readShownImages('x')).toBeUndefined();
    expect(readShownImages([])).toBeUndefined();
  });
});
