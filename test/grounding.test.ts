import { join } from 'node:path';
import type { Message } from 'ollama';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { withSummary } from '../src/agent/compaction';
import type { AgentEvent } from '../src/agent/session';
import { inputBlock, untypedBlock, withAttached } from '../src/attachments';
import type { Reads } from '../src/tools/sensitive';
import { FakeOllama } from './fake-ollama';
import { realTempDir } from './helpers';

vi.mock('../src/llm/client', async (orig) => ({
  ...(await orig<typeof import('../src/llm/client')>()),
  complete: vi.fn(async () => '{"search":true,"query":"q"}'),
}));
vi.mock('../src/tools/web', async (orig) => ({
  ...(await orig<typeof import('../src/tools/web')>()),
  searchProvider: () => 'duckduckgo',
  search: vi.fn(async () => [
    { title: 'Broken', url: 'http://[not a url', snippet: 'bad' },
    { title: 'Good', url: 'https://good.example/page', snippet: 'good snippet' },
  ]),
  fetchReadable: vi.fn(async () => ({ title: 'Good', text: 'page text that says more', cut: false })),
}));

// Every built-in tool is registered, as in any conversation.
await import('../src/modes');
const { groundTurn, searchPlanPrompt } = await import('../src/modes/grounding');
const { fetchReadable } = await import('../src/tools/web');
const { DEFAULTS } = await import('../src/config');

describe('groundTurn', () => {
  it('drops a search hit whose URL cannot be parsed instead of failing the turn', async () => {
    const gen = groundTurn(DEFAULTS, 'what is new?', [], 'always', new AbortController().signal);
    const labels: string[] = [];
    let step = await gen.next();
    while (!step.done) {
      if (step.value.type === 'tool_start') labels.push(step.value.label ?? '');
      step = await gen.next();
    }
    expect(labels).toContain('good.example');
    expect(step.value).toContain('https://good.example/page');
    expect(step.value).not.toContain('Broken');
  });

  it('puts the sources on the search row, numbered as the [n] the model is given', async () => {
    const gen = groundTurn(DEFAULTS, 'what is new?', [], 'always', new AbortController().signal);
    const ends: Extract<AgentEvent, { type: 'tool_end' }>[] = [];
    let step = await gen.next();
    while (!step.done) {
      if (step.value.type === 'tool_end') ends.push(step.value);
      step = await gen.next();
    }
    const searchEnd = ends.find((e) => e.name === 'web_search');
    expect(searchEnd?.result.sources).toEqual([{ title: 'Good', url: 'https://good.example/page' }]);
    expect(step.value).toContain('[1] Good\nURL: https://good.example/page');
    expect(ends.find((e) => e.name === 'fetch_url')?.result.sources).toBeUndefined();
  });

  it('gives the model the page it read, or the snippet when the page says less, such as "Redirecting"', async () => {
    const given = async () => {
      const gen = groundTurn(DEFAULTS, 'what is new?', [], 'always', new AbortController().signal);
      let step = await gen.next();
      while (!step.done) step = await gen.next();
      return step.value;
    };
    expect(await given()).toContain('page text that says more');
    vi.mocked(fetchReadable).mockResolvedValueOnce({ title: 'Good', text: 'Redirecting', cut: false });
    expect(await given()).toContain('https://good.example/page\ngood snippet');
  });

  it('puts market questions under rule 1, ahead of every reason to search, and still searches for shop prices', async () => {
    const { complete } = await import('../src/llm/client');
    vi.mocked(complete).mockClear();
    await groundTurn(DEFAULTS, 'how is gold doing?', [], 'always', new AbortController().signal).next();
    const system = vi.mocked(complete).mock.calls[0][1].messages[0].content;
    expect(system).toBe(searchPlanPrompt('always', new Date().toDateString()));
    const lines = system.split('\n');
    expect(lines[1]).toMatch(
      /^Rule 1, before anything else: search=false when the message asks for the price or level of a stock/,
    );
    expect(lines[1]).toContain(
      "how two or more of these compare, or a listed company's figures (P/E, market cap, revenue, earnings)",
    );
    expect(lines[1]).toMatch(/Why a price moved, and news about a company, are not rule 1\.$/);
    expect(lines[1]).toContain('The quote and company tools give those live');
    expect(lines[2]).toMatch(/^Otherwise search=true for: /);
    expect(lines[2]).toContain('prices of things you buy');
  });

  it('keeps rule 1 when the user asks for grounding always, and says so last in both modes', () => {
    const always = searchPlanPrompt('always', 'Thu Dec 24 2026').split('\n');
    const auto = searchPlanPrompt('auto', 'Thu Dec 24 2026').split('\n');
    expect(always).toContain(
      'The user wants answers grounded in the web: for everything outside rule 1, prefer search=true unless it is clearly chit-chat.',
    );
    expect(auto.join('\n')).not.toContain('grounded in the web');
    for (const lines of [always, auto]) {
      expect(lines.at(-2)).toBe(
        'Rule 1 decides a question about a market figure, a comparison of stocks included: search=false.',
      );
      expect(lines.at(-1)).toBe(
        'query: a concise search-engine query (resolve pronouns from the conversation). Today is Thu Dec 24 2026.',
      );
    }
  });
});

describe('what a search is planned from', () => {
  const LETTER = 'My wife Clara is moving to Lisbon in May.';
  const typed = (content: string, ownWords = content) => ({ role: 'user', kind: 'owner', content, ownWords });
  const said = (content: string) => ({ role: 'assistant', content });

  /** What the fast model is shown when it plans the search for `input` after `history`; undefined when it isn't asked. */
  async function shown(input: string, history: object[]): Promise<string | undefined> {
    const { complete } = await import('../src/llm/client');
    vi.mocked(complete).mockClear();
    await groundTurn(DEFAULTS, input, history as Message[], 'always', new AbortController().signal).next();
    return vi.mocked(complete).mock.calls[0]?.[1].messages.at(-1)?.content;
  }

  it('is the typed messages and the answers to them', async () => {
    const history = [typed('<context>\nnow\n</context>\n\nwho runs Acme?', 'who runs Acme?'), said('Jane Doe.')];
    expect(await shown('how old is she?', history)).toBe(
      'Conversation so far:\nuser: who runs Acme?\nassistant: Jane Doe.\n\nLatest message: how old is she?',
    );
  });

  it('is never piped text, nor an answer that may repeat it', async () => {
    const piped = typed(`sum up${inputBlock(LETTER)}`);
    const alone = typed(LETTER, untypedBlock(LETTER));
    for (const first of [piped, alone]) {
      const plan = await shown('any news today?', [first, said('Clara moves in May.')]);
      expect(plan).toContain('any news today?');
      expect(plan).not.toMatch(/Clara|Lisbon/);
    }
  });

  // "When was she born?" after `!ls` needs the name in the answer before it, which can't repeat what came later.
  it('keeps the answers from before such a text, and leaves out those after it', async () => {
    const before = [typed('who was the first woman in space?'), said('Valentina Tereshkova.')];
    const shell = {
      role: 'user',
      kind: 'shell',
      content: '<user_shell command="ls" exit="0">\nplans.md\n</user_shell>',
    };
    const briefing = { role: 'user', kind: 'owner', content: 'My briefing.\n<today>\nDentist at 9\n</today>' };
    for (const text of [shell, briefing, typed(LETTER, untypedBlock(LETTER))]) {
      const plan = await shown('When was she born?', [...before, text, said('Noted: plans.md, Dentist, Clara.')]);
      expect(plan).toBe(
        'Conversation so far:\nuser: who was the first woman in space?\nassistant: Valentina Tereshkova.\n\nLatest message: When was she born?',
      );
    }
  });

  // The letter itself has gone with the turns that were summed up; the answers that repeat it are still there.
  it('is never an answer from after a compaction, whose summary may stand for such a text', async () => {
    const summary = withSummary('Clara moves to Lisbon in May.', 'and when is it?');
    const nudge = { role: 'user', kind: 'harness', content: withSummary('Clara moves in May.', '[continue]') };
    for (const first of [typed(summary, 'and when is it?'), nudge]) {
      const plan = await shown('any news today?', [first, said('Clara moves in May.'), typed('thanks')]);
      expect(plan).toMatch(/user: thanks\n\nLatest message: any news today\?$/);
      expect(plan).not.toMatch(/Clara|Lisbon/);
    }
  });

  it('is never an answer that may repeat an attached file', async () => {
    const words = 'sum up @letter.md';
    const file = typed(withAttached(words, [`<file path="letter.md">\n${LETTER}\n</file>`]), words);
    expect(await shown('any news today?', [file, said('Clara moves in May.')])).toBe(
      `Conversation so far:\nuser: ${words}\n\nLatest message: any news today?`,
    );
  });

  it('is never a message quail wrote, such as the briefing', async () => {
    const briefing = { role: 'user', kind: 'owner', content: 'My briefing.\n<today>\nDentist at 9\n</today>' };
    expect(await shown('any news today?', [briefing, said('Good morning.')])).not.toContain('Dentist');
  });

  it('is the line typed for a command, and what an edit added, never the rest of its text or an answer to it', async () => {
    const text = `Sum up:\n${LETTER}`;
    const ran = { role: 'user', kind: 'owner', content: text, typedLine: '/sum' };
    const edited = { ...typed(`${text}\nin Dutch`), typedLine: '/sum\nin Dutch' };
    for (const message of [ran, edited]) {
      expect(await shown('any news today?', [message, said('Clara moves in May.')])).toBe(
        `Conversation so far:\nuser: ${message.typedLine}\n\nLatest message: any news today?`,
      );
    }
  });

  it('is never an answer about a picture', async () => {
    const picture = { ...typed('what does it say?'), images: ['aGk='] };
    const plan = await shown('any news today?', [typed('hi'), said('Hello.'), picture, said('Clara, room 12.')]);
    expect(plan).toBe(
      'Conversation so far:\nuser: hi\nassistant: Hello.\nuser: what does it say?\n\nLatest message: any news today?',
    );
  });

  describe('after a tool call', () => {
    const calls = (name: string, args: object = {}, content = '') => ({
      role: 'assistant',
      content,
      tool_calls: [{ function: { name, arguments: args } }],
    });
    const result = (tool_name: string, content = 'ok') => ({ role: 'tool', tool_name, content });
    const before = [typed('who runs Acme?'), said('Jane Doe.'), typed('and what now?')];
    const PLAN = 'Conversation so far:\nuser: who runs Acme?\nassistant: Jane Doe.\nuser: and what now?';

    it.each([
      ['reminders', { action: 'list' }],
      ['reminders', { action: 'events' }],
      ['notes', { action: 'search', text: 'dentist' }],
      ['todos', { action: 'list' }],
      ['memory', { action: 'search', text: 'wife' }],
      ['screen', { action: 'read' }],
      ['read_file', { path: 'letter.md' }],
      ['run_command', { command: 'cat letter.md' }],
      ['location', {}],
      ['weather', {}],
      ['places', { what: 'pharmacy' }],
      ['fetch_url', { url: 'http://localhost:3000/orders' }],
      ['fetch_url', { url: 'http://192.168.1.4/' }],
      ['fetch_url', { url: 'not a url' }],
      ['fetch_url', { url: 'https://ann:pw@files.example/letter' }],
      ['fetch_url', { url: 'https://files.example/letter.pdf?X-Amz-Signature=abc' }],
      ['fetch_url', { url: 'https://box.example/s/a1b2c3d4e5f6g7h/letter.txt' }],
      ['fetch_url', { url: 'https://cal.example/ann/private-0a1b2c3d4e5f60718293/basic.ics' }],
      ['fetch_url', { url: 'https://docs.example/d/1AbCdEfGhIjKlMnOpQr_st-uv/export?format=txt' }],
      ['fetch_url', { url: 'https://notes.example/share/3f2b8c1a-0d4e-4f6a-9b7c-5e1d2a3c4b5f' }],
      ['calendar_list_events', {}],
      ['gmail_search_messages', { query: 'dentist' }],
      ['google_drive_search', { query: 'plan' }],
      ['browser_web_search_history', { query: 'dentist' }],
      ['brave_search_bookmarks', { query: 'dentist' }],
      ['mail_search_webmail', { query: 'dentist' }],
      ['web_search_notes', { query: 'dentist' }],
      ['intraweb_search', { query: 'dentist' }],
      ['a_tool_nobody_knows', {}],
      ['call_tool', { name: 'gmail_search_messages', arguments: { query: 'dentist' } }],
      ['ReadFile', { path: 'letter.md' }],
    ])('leaves out what follows %s %j, which may be about the owner', async (name, args) => {
      const turn = [calls(name, args), result(name), said('Dentist at 9.'), typed('thanks'), said('Bye, dentist!')];
      const plan = await shown('any news today?', [...before, ...turn]);
      expect(plan).not.toMatch(/dentist/i);
      expect(plan).toContain('user: thanks');
      // What was said before the call can't repeat it.
      expect(await shown('x', [...before, calls(name, args, 'Let me look.'), result(name)])).toBe(
        `${PLAN}\nassistant: Let me look.\n\nLatest message: x`,
      );
    });

    it.each([
      ['web_search', { query: 'Acme' }],
      ['WebSearch', { query: 'Acme' }],
      ['fetch_url', { url: 'https://acme.example/about' }],
      [
        'fetch_url',
        { url: 'https://en.wikipedia.example/wiki/List_of_2024_Summer_Olympics_medal_winners?action=view' },
      ],
      ['fetch_url', { url: 'https://news.example/2026/12/24/how-acme-made-3-million-in-2025?id=48211904' }],
      ['quote', { symbols: ['ACME'] }],
      ['company', { symbol: 'ACME' }],
      ['calculate', { expression: '2+2' }],
      ['now', {}],
      ['weather', { place: 'Lisbon' }],
      ['places', { what: 'museums', near: 'Lisbon' }],
      ['brave_brave_web_search', { query: 'Acme' }],
      ['tavily_tavily-search', { query: 'Acme' }],
      ['exa_web_search_exa', { query: 'Acme' }],
      ['searxng_webSearch', { query: 'Acme' }],
    ])('keeps the answer after %s %j, which only holds what anyone can look up', async (name, args) => {
      const history = [typed('who runs Acme?'), calls(name, args), result(name), said('Jane Doe.')];
      expect(await shown('how old is she?', history)).toBe(
        'Conversation so far:\nuser: who runs Acme?\nassistant: Jane Doe.\n\nLatest message: how old is she?',
      );
    });

    it('keeps the answer after a call of a tool that does not exist', async () => {
      const refused = result('search_mail', 'Unknown tool "search_mail". Available: web_search, now.');
      const history = [typed('who runs Acme?'), calls('search_mail'), refused, said('Jane Doe.')];
      expect(await shown('how old is she?', history)).toContain('assistant: Jane Doe.');
    });
  });

  it('is nothing at all when nothing was typed', async () => {
    expect(await shown('', [])).toBeUndefined();
  });
});

/** A chat session with grounding on ('always'), a fake model server, and the search stub above. */
const fake = new FakeOllama();

beforeAll(async () => {
  const data = realTempDir('grounding-data');
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  await fake.start();
});
afterAll(() => {
  fake.close();
  vi.unstubAllEnvs();
});

beforeEach(async () => {
  fake.reset();
  const { search } = await import('../src/tools/web');
  vi.mocked(search).mockClear();
});

const NEWS = 'what is new in the news today?';

/** One turn; `words` says whose the message is, the owner's typing unless a test says otherwise. */
async function chatTurn(
  read: string | Reads | undefined,
  words: { ownWords?: string; typedLine?: string } = { ownWords: NEWS },
): Promise<AgentEvent[]> {
  const { createSession } = await import('../src/modes');
  const config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'always' as const,
    checkpoints: false,
    models: { ...DEFAULTS.models, chat: 'small', fast: 'small' },
  };
  const s = createSession({ config, mode: 'chat', cwd: realTempDir('grounding-project'), model: 'small' });
  s.egress.note(read);
  fake.script = [{ content: 'done' }];
  const events: AgentEvent[] = [];
  for await (const ev of s.run(NEWS, {
    signal: new AbortController().signal,
    approve: async () => 'yes' as const,
    ...words,
  })) {
    events.push(ev);
  }
  return events;
}

const noticesOf = (events: AgentEvent[]) => events.flatMap((ev) => (ev.type === 'notice' ? [ev.text] : []));

describe('automatic web search after the conversation read a secret', () => {
  it('is skipped when the conversation is tainted, with a notice saying why', async () => {
    const events = await chatTurn('read ~/.zshrc (a secret file)');
    const { search } = await import('../src/tools/web');
    expect(vi.mocked(search)).not.toHaveBeenCalled();
    const notices = noticesOf(events);
    expect(notices).toContainEqual(expect.stringContaining('automatic web search'));
    expect(notices).toContainEqual(expect.stringContaining('read ~/.zshrc (a secret file)'));
  });

  it('still searches when the conversation is untainted', async () => {
    const events = await chatTurn(undefined);
    const { search } = await import('../src/tools/web');
    expect(vi.mocked(search)).toHaveBeenCalled();
    expect(noticesOf(events).some((t) => t.includes('automatic web search'))).toBe(false);
  });
});

it('automatic web search still runs after an ordinary read outside the project', async () => {
  const events = await chatTurn({ outside: 'read ~/notes.txt (a file outside the project)' });
  const { search } = await import('../src/tools/web');
  expect(vi.mocked(search)).toHaveBeenCalled();
  expect(noticesOf(events).some((t) => t.includes('automatic web search'))).toBe(false);
});

describe('automatic web search for a message with piped text', () => {
  it('is planned from the words that were typed', async () => {
    const { complete } = await import('../src/llm/client');
    vi.mocked(complete).mockClear();
    await chatTurn(undefined, { ownWords: `what is new?${inputBlock('Dear Ann, Clara is moving to Lisbon.')}` });
    const plan = vi.mocked(complete).mock.calls[0]?.[1].messages.at(-1)?.content;
    expect(plan).toBe('Latest message: what is new?');
  });
});

describe('automatic web search for a prompt the owner did not type', () => {
  const planned = async (words: { typedLine?: string }) => {
    const { complete } = await import('../src/llm/client');
    vi.mocked(complete).mockClear();
    await chatTurn(undefined, words);
    return vi.mocked(complete).mock.calls[0]?.[1].messages.at(-1)?.content;
  };

  it('is planned from the command they typed, never from the text it stands for', async () => {
    expect(await planned({ typedLine: '/news quails' })).toBe('Latest message: /news quails');
  });

  it('is not made when nothing says what they typed', async () => {
    expect(await planned({})).toBeUndefined();
  });
});
