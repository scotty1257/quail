import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '../src/agent/session';
import { OWNER_SAID } from '../src/autonomy/label';
import type { Config } from '../src/config';
import { setProviders } from '../src/llm/providers';
import { ASSISTANT_LINE, createSession } from '../src/modes';
import { PURPOSES, type PurposeSpec } from '../src/modes/background';
import * as store from '../src/store/assistant';
import { closeDb } from '../src/store/db';
import { FakeOpenAI } from './fake-openai';
import { aHost, aRun, backgroundConfigFor, backgroundHome } from './fakes/background';

/**
 * The cache prefix and the assistant (I19): whether a chat has the `assistant` tool is decided once, when the
 * conversation is made, so its system prompt and tool schemas never change in the middle of it.
 */

const near = new FakeOpenAI('llama');
let home: string;
beforeAll(() => near.start());
afterAll(() => near.close());
beforeEach(() => {
  near.reset();
  home = backgroundHome();
});
afterEach(() => {
  closeDb();
  setProviders({});
  vi.unstubAllEnvs();
});

const configOn = (on: boolean): Config => {
  const config = backgroundConfigFor(near);
  config.assistant = { ...config.assistant, on };
  return config;
};

const chat = (config: Config): Session =>
  createSession({ config, mode: 'chat', cwd: home, skills: false, browser: false, screen: false });

const toolNames = (s: Session) => s.frozenPrefix.tools.map((t) => t.function.name);

async function turn(session: Session, text: string) {
  near.script.push({ content: 'Fine.' });
  for await (const _ of session.run(text, { signal: new AbortController().signal, approve: async () => 'no' }));
}

describe('the chat’s prefix and the assistant', () => {
  it('has neither the tool nor its line when the assistant is off, and is the same text without them', () => {
    const off = chat(configOn(false)).frozenPrefix;
    const on = chat(configOn(true)).frozenPrefix;
    expect(off.tools.map((t) => t.function.name)).not.toContain('assistant');
    expect(off.system).not.toContain(ASSISTANT_LINE);
    expect(on.system).toContain(`\n\n${ASSISTANT_LINE}\n\n`);
    expect(on.system.replace(`\n\n${ASSISTANT_LINE}`, '')).toBe(off.system);
    const names = (tools: typeof on.tools) => tools.map((t) => t.function.name);
    expect(names(on.tools).filter((name) => name !== 'assistant')).toEqual(names(off.tools));
    // reminders has more actions with the assistant on, as it had before the assistant tool.
    const rest = (tools: typeof on.tools) =>
      JSON.stringify(tools.filter((t) => t.function.name !== 'assistant' && t.function.name !== 'reminders'));
    expect(rest(on.tools)).toBe(rest(off.tools));
  });

  it('stays as it was when the assistant is turned on in the middle of a conversation', async () => {
    const config = configOn(false);
    const session = chat(config);
    await turn(session, 'Hello.');
    config.assistant = { ...config.assistant, on: true };
    await turn(session, 'What waits for my answer?');
    const [first, second] = near.requests as { messages: { role: string; content: string }[]; tools: unknown[] }[];
    expect(second.messages[0]).toEqual(first.messages[0]);
    expect(JSON.stringify(second.tools)).toBe(JSON.stringify(first.tools));
    expect(toolNames(session)).not.toContain('assistant');
  });
});

describe('a chat made with the assistant on', () => {
  it('sends the same prefix after a row is held and the setting is turned off', async () => {
    const config = configOn(true);
    const session = chat(config);
    await turn(session, 'Hello.');
    store.proposeRow(
      {
        ...{ kind: 'mail.send', scope: 'to:ana@example.com', recipients: ['ana@example.com'] },
        shown: { title: 'Send a mail to ana@example.com', rows: [], body: 'Yes.' },
      },
      {
        ...{ tool: 'mail', args: { action: 'send', to: 'ana@example.com', text: 'Yes.' }, key: 'k-1', cause: 'job:1' },
        ...{ control: OWNER_SAID, content: OWNER_SAID, model: 'near/ornith', origin: 'chat' as const },
        ...{ state: 'held' as const, due: Date.now() + 600_000, by: 'owner' as const },
      },
    );
    config.assistant = { ...config.assistant, on: false };
    await turn(session, 'What goes out soon?');
    const [first, second] = near.requests as { messages: { role: string; content: string }[]; tools: unknown[] }[];
    expect(second.messages[0].content).toBe(first.messages[0].content);
    expect(JSON.stringify(second.tools)).toBe(JSON.stringify(first.tools));
    expect(toolNames(session)).toContain('assistant');
  });
});

describe('a background session’s prefix', () => {
  it('has the same schemas of the new tools in two runs of a purpose that names them', () => {
    const named = ['inbox', 'free_time', 'draft_reply', 'mail', 'ask_later', 'later', 'finish'];
    const draft = PURPOSES.draft as PurposeSpec;
    const purposes = PURPOSES as Record<string, PurposeSpec>;
    purposes.initiative = { ...draft, tools: named };
    try {
      const prefixOf = (id: string, ownWords: string) =>
        createSession({
          config: configOn(true),
          mode: 'chat',
          cwd: home,
          background: aHost(aRun({ id, purpose: 'initiative', ownWords, cause: `job:${id}` })),
        }).frozenPrefix;
      const [one, two] = [prefixOf('run-1', 'Ana wrote about lunch.'), prefixOf('run-2', 'The boiler is broken.')];
      expect(one.tools.map((t) => t.function.name)).toEqual(named);
      expect(JSON.stringify(two.tools)).toBe(JSON.stringify(one.tools));
      expect(two.system).toBe(one.system);
    } finally {
      delete purposes.initiative;
    }
  });

  it('is the same for two runs of one purpose, whatever each is about', () => {
    const background = (id: string, ownWords: string) =>
      createSession({
        config: configOn(true),
        mode: 'chat',
        cwd: home,
        background: aHost(aRun({ id, ownWords, cause: `job:${id}` })),
      }).frozenPrefix;
    const [one, two] = [background('run-1', 'Answer Ana.'), background('run-2', 'Answer Bo about the boiler.')];
    expect(two.system).toBe(one.system);
    expect(JSON.stringify(two.tools)).toBe(JSON.stringify(one.tools));
  });
});
