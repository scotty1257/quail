import type { Message } from 'ollama';
import { describe, expect, it } from 'vitest';
import {
  compactionNeed,
  compactionPoint,
  DIGEST_MAX_CHARS,
  digestBatches,
  digestedNote,
  digestItems,
  digestRequest,
  droppedTurnsRequest,
  fitText,
  keepFrom,
  keptTurns,
  leftOutNotice,
  mergePinned,
  messageTokens,
  oldToolOutput,
  parseDigests,
  parsePinned,
  renderTurns,
  shortenMessages,
  withDigests,
  withSummary,
} from '../src/agent/compaction';
import { asSent } from '../src/agent/request';
import { isCompacted } from '../src/agent/storedcall';
import { withAttached } from '../src/attachments';
import { DEFAULTS } from '../src/config';
import { stripContext } from '../src/interaction/strip';
import { estimateTokens } from '../src/llm/tokens';
// The built-in tools register as their modules load; edit_file and write_file are called by other names here.
import '../src/tools/edit';

/** One token per character keeps the arithmetic readable. */
const chars = (m: Message) => m.content.length;
const user = (content: string): Message => ({ role: 'user', content });
const tool = (content: string, tool_name = 'read_file'): Message => ({ role: 'tool', content, tool_name });
const reply = (content: string): Message => ({ role: 'assistant', content });

describe('compactionNeed', () => {
  const c = DEFAULTS.compaction;
  it('summarizes past the trigger, only trims within the cooldown when nearly full', () => {
    expect(compactionNeed(0.5, 99, c)).toBe(false);
    expect(compactionNeed(0.8, c.cooldownSteps, c)).toBe('summarize');
    expect(compactionNeed(0.8, 0, c)).toBe(false);
    expect(compactionNeed(0.97, 0, c)).toBe('trim');
  });
});

describe('compactionPoint', () => {
  const c = DEFAULTS.compaction;
  it('is the last count compactionNeed leaves alone: one token more and the conversation is summarized', () => {
    const budget = 122_880;
    const point = compactionPoint(budget, c) ?? 0;
    expect(point).toBe(95_846);
    expect(compactionNeed(point / budget, 99, c)).toBe(false);
    expect(compactionNeed((point + 1) / budget, 99, c)).toBe('summarize');
  });

  it('is undefined when the budget or the trigger gives no whole count above zero', () => {
    expect(compactionPoint(0, c)).toBeUndefined();
    expect(compactionPoint(Number.NaN, c)).toBeUndefined();
    expect(compactionPoint(1000, { ...c, trigger: 0 })).toBeUndefined();
    expect(compactionPoint(Number.POSITIVE_INFINITY, c)).toBeUndefined();
  });
});

describe('keepFrom', () => {
  it('keeps whole turns from the end while they fit, and always the latest one', () => {
    const msgs = [user('a'.repeat(50)), reply('b'.repeat(50)), user('c'.repeat(10)), reply('d'.repeat(10))];
    expect(keepFrom(msgs, 30, chars)).toBe(2);
    expect(keepFrom(msgs, 200, chars)).toBe(0);
    expect(keepFrom(msgs, 1, chars)).toBe(2);
  });

  it('starts the kept history at the user’s own request, not at an automatic check', () => {
    const check = '[automatic check] `npm test` failed (exit 1). Fix the problems, then finish:\nFAIL parser';
    const msgs = [
      user('USER-REQUEST refactor the parser'),
      { role: 'assistant', content: '', tool_calls: [{ function: { name: 'read_file', arguments: {} } }] } as Message,
      tool('x'),
      reply('y'),
      tool('z'),
      user(check),
      reply('w'),
      tool('v'),
    ];
    expect(keepFrom(msgs, 30, () => 10)).toBe(0);
  });

  it('falls back to every user message when none is a real request', () => {
    const msgs = [
      user('[automatic check] `npm test` failed'),
      reply('a'),
      tool('b'),
      user('[continue] go on'),
      reply('c'),
    ];
    expect(keepFrom(msgs, 30, () => 10)).toBe(3);
  });
});

describe('removing old tool output', () => {
  const removeOld = (msgs: Message[], keep: number, tokens: (t: string) => number) =>
    withDigests(
      msgs,
      oldToolOutput(msgs, { keep, big: (m) => tokens(m.content) >= 200 }),
      new Map(),
      'to free context',
      tokens,
    );

  it('replaces older large results with a note and counts what it freed', () => {
    const big = 'x\n'.repeat(150);
    const msgs = [user('go'), tool(big), tool('small'), tool(big)];
    const { messages, freed } = removeOld(msgs, 1, (t) => t.length);
    const note = '[output removed to free context (151 lines) — call read_file again if you still need it]';
    expect(messages[1].content).toBe(note);
    // What went, less the note that took its place.
    expect(freed).toBe(big.length - note.length);
    expect(messages[2].content).toBe('small');
    expect(messages[3].content).toBe(big);
  });

  it('leaves results that were already removed alone', () => {
    const note = `[output removed to free context (1 lines)${'.'.repeat(300)}`;
    const { freed } = removeOld([tool(note), tool('last')], 1, (t) => t.length);
    expect(freed).toBe(0);
  });
});

describe('digests of old tool output', () => {
  const big = 'x\n'.repeat(150);
  const call = (name: string, args: Record<string, unknown>[]): Message => ({
    role: 'assistant',
    content: '',
    tool_calls: args.map((a) => ({ function: { name, arguments: a } })),
  });

  it('picks the results the trim and keptTurns would remove, skipping ones already compacted', () => {
    const digested = digestedNote(tool(big), 'short');
    const msgs = [
      user('go'),
      tool(big),
      tool('small'),
      tool(digested),
      tool(`[output removed${'.'.repeat(400)}`),
      tool(big),
    ];
    expect(oldToolOutput(msgs, { keep: 1, big: (m) => m.content.length >= 200 })).toEqual([1]);
    expect(oldToolOutput(msgs, { from: 2, keep: 1, big: () => true })).toEqual([2]);
    expect(isCompacted(digested)).toBe(true);
    expect(isCompacted(big)).toBe(false);
  });

  it('names each result with the call that made it, in the order of the calls', () => {
    const msgs = [
      user('go'),
      call('read_file', [{ path: 'a.ts' }, { path: 'b.ts' }]),
      tool('A', 'read_file'),
      tool('B', 'read_file'),
      call('call_tool', [{ name: 'grep', arguments: { pattern: 'x' } }]),
      tool('G', 'grep'),
    ];
    expect(digestItems(msgs, [3, 5])).toEqual([
      { id: 3, tool: 'read_file', args: '{"path":"b.ts"}', content: 'B' },
      { id: 5, tool: 'grep', args: '{"pattern":"x"}', content: 'G' },
    ]);
  });

  it('names the tool that ran, not the name the model called it by (#466)', () => {
    const output = `(ran as run_command)\n${big}`;
    const msgs = [
      user('go'),
      call('bash', [{ command: 'npm test' }]),
      tool(output, 'bash'),
      call('call_tool', [{ name: 'Read', arguments: { file_path: 'a.ts' } }]),
      tool('(ran as read_file)\n1 | a', 'call_tool'),
    ];
    expect(digestItems(msgs, [2, 4]).map((d) => d.tool)).toEqual(['run_command', 'read_file']);
    expect(digestedNote(msgs[2], 'It failed.')).toMatch(/^\[earlier output of run_command, .* call run_command again/);
    const { messages } = withDigests(msgs, [2], new Map(), 'to free context', (t) => t.length);
    expect(messages[2].content).toMatch(/^\[output removed .* call run_command again/);
    // The call itself stays as the model wrote it: it is part of the cached prefix.
    expect(messages.filter((_, i) => i !== 2)).toEqual(msgs.filter((_, i) => i !== 2));
  });

  it("names the tool that was called when its output begins like quail's note of another (#490)", () => {
    const output = `(ran as run_command)\n${big}`;
    const msgs = [user('go'), call('notes_get', [{ id: 1 }]), tool(output, 'notes_get')];
    expect(digestItems(msgs, [2]).map((d) => d.tool)).toEqual(['notes_get']);
    expect(digestedNote(msgs[2], 'It failed.')).toMatch(/^\[earlier output of notes_get, .* call notes_get again/);
  });

  it('builds a standalone request: the instruction, then each output with its call', () => {
    const [system, outputs] = digestRequest([
      { id: 7, tool: 'run_command', args: '{"command":"npm test"}', content: 'FAIL a.test.ts' },
    ]);
    expect(system.role).toBe('system');
    expect(system.content).toMatch(/errors and failures/);
    expect(system.content).toMatch(/"digests"/);
    expect(outputs.content).toContain(
      '<output id="7" tool="run_command" call="{\\"command\\":\\"npm test\\"}">\nFAIL a.test.ts\n</output>',
    );
  });

  it('cuts one huge output to fit, keeping its head and tail', () => {
    const text = `HEAD${'m'.repeat(10_000)}TAIL`;
    const cut = fitText(text, 1000, (t) => t.length);
    expect(cut.length).toBeLessThanOrEqual(1000);
    expect(cut.startsWith('HEAD')).toBe(true);
    expect(cut.endsWith('TAIL')).toBe(true);
    expect(cut).toMatch(/characters left out/);
    expect(fitText('short', 1000, (t) => t.length)).toBe('short');
  });

  it('batches outputs so each request fits, cutting the one too big for any', () => {
    const item = (id: number, n: number) => ({ id, tool: 't', args: '', content: 'z'.repeat(n) });
    const batches = digestBatches([item(1, 400), item(2, 400), item(3, 5000), item(4, 100)], 1000, (t) => t.length);
    expect(batches.map((b) => b.map((i) => i.id))).toEqual([[1, 2], [3], [4]]);
    expect(batches[1][0].content.length).toBeLessThanOrEqual(1000);
    const many = Array.from({ length: 8 }, (_, i) => item(i, 1));
    expect(digestBatches(many, 1000, (t) => t.length, 6).map((b) => b.length)).toEqual([6, 2]);
  });

  it('reads the digests by id, tolerating fences, string ids and junk, and caps their length', () => {
    const raw =
      '```json\n{"digests":[{"id":3,"digest":" read a.ts: 40 lines "},{"id":"5","digest":"grep: 2 hits"},{"id":9,"digest":"stray"},{"id":6,"digest":""},{"id":6,"digest":"' +
      'w'.repeat(2000) +
      '"}]}\n```';
    const d = parseDigests(raw, new Set([3, 5, 6]));
    expect(d.get(3)).toBe('read a.ts: 40 lines');
    expect(d.get(5)).toBe('grep: 2 hits');
    expect(d.has(9)).toBe(false);
    expect(d.get(6)!.length).toBe(DIGEST_MAX_CHARS);
    expect(parseDigests('{"digests":[{"id":3,"digest":"line one\nline two"},]}', new Set([3])).get(3)).toBe(
      'line one\nline two',
    );
    expect(parseDigests('no json here', new Set([3])).size).toBe(0);
    expect(parseDigests('{"digests": "nope"}', new Set([3])).size).toBe(0);
  });

  it('replaces each result with its digest, or the removal note when it has none', () => {
    const msgs = [user('go'), tool(big), tool(big, 'grep'), tool('last')];
    const { messages, freed } = withDigests(
      msgs,
      [1, 2],
      new Map([[1, 'a.ts has 150 x lines']]),
      'to free context',
      (t) => t.length,
    );
    expect(messages[1].content).toBe(
      '[earlier output of read_file, compacted from 151 lines — call read_file again for the full text]\na.ts has 150 x lines',
    );
    expect(messages[2].content).toMatch(/^\[output removed to free context \(151 lines\) — call grep again/);
    expect(messages[3]).toBe(msgs[3]);
    expect(freed).toBe(2 * big.length - messages[1].content.length - messages[2].content.length);
  });

  it('removes an output whose digest would be no smaller than the output itself', () => {
    const output = 'y'.repeat(150);
    const { messages } = withDigests(
      [tool(output)],
      [0],
      new Map([[0, 'z'.repeat(150)]]),
      'to free context',
      (t) => t.length,
    );
    expect(messages[0].content).toMatch(/^\[output removed to free context/);
  });

  it('leaves a digest alone at the next compaction, whatever its size', () => {
    const digest = digestedNote(tool(big), 'd'.repeat(DIGEST_MAX_CHARS));
    const tail = [user('task'), tool(digest), tool('a'), tool('b'), tool('c')];
    expect(keptTurns(tail, 'new', () => 10_000)[1].content).toBe(digest);
    expect(oldToolOutput([tool(digest), tool('last')], { keep: 1, big: () => true })).toEqual([]);
  });
});

describe('a summary of turns about to be dropped', () => {
  const none = { task: '', constraints: [], decisions: [], files: [], progress: '' };
  it('renders the turns as plain text, without the summary already pinned, and cuts long output', () => {
    const turns = renderTurns(
      [
        user(withSummary('Task: old', 'fix the parser')),
        {
          role: 'assistant',
          content: 'Reading it.',
          tool_calls: [{ function: { name: 'read_file', arguments: { path: 'parser.ts' } } }],
        },
        tool(`${'p'.repeat(3000)}END`),
        { role: 'user', kind: 'harness', content: 'The checks failed.' } as Message,
        reply('Fixed.'),
      ],
      100_000,
      (t) => t.length,
    );
    expect(turns).not.toMatch(/conversation_summary|Task: old/);
    expect(turns).toMatch(
      /^User: fix the parser\n\nAssistant: Reading it\.\n\nAssistant called read_file \{"path":"parser\.ts"\}\n\nOutput of read_file:\np+/,
    );
    expect(turns).toMatch(/characters left out[\s\S]*END\n\nquail: The checks failed\.\n\nAssistant: Fixed\.$/);
    expect(renderTurns([user('x'.repeat(5000))], 500, (t) => t.length).length).toBeLessThanOrEqual(500);
  });

  it('names an edit made under another name as one, so the summary can say the file changed (#466)', () => {
    const render = (name: string, content: string) =>
      renderTurns(
        [
          {
            role: 'assistant',
            content: '',
            tool_calls: [
              { function: { name, arguments: { path: 'a.ts' } } },
              { function: { name: 'read_file', arguments: { path: 'b.ts' } } },
            ],
          },
          tool(content, name),
          tool('1 | b'),
        ],
        100_000,
        (t) => t.length,
      );
    for (const [name, content, ran] of [
      ['Write', '(ran as write_file)\nWrote a.ts.', 'write_file'],
      ['Edit', '(ran as edit_file)\nEdited a.ts.', 'edit_file'],
      ['functions.edit_file', 'Edited a.ts.', 'edit_file'],
      ['Edit_File', 'Edited a.ts.', 'edit_file'],
      ['open_file', 'an MCP server answered', 'open_file'],
    ] as const) {
      const turns = render(name, content);
      expect(turns).toContain(`Assistant called ${ran} {"path":"a.ts"}`);
      expect(turns).toContain(`Output of ${ran}:\n`);
      expect(turns).toContain('Assistant called read_file {"path":"b.ts"}');
    }
  });

  it('asks for pinned facts after the turns, carrying the facts already pinned', () => {
    const [m] = droppedTurnsRequest('User: hi', { ...none, task: 'ship it' });
    expect(m.role).toBe('user');
    expect(m.content).toMatch(/^<earlier_turns>\nUser: hi\n<\/earlier_turns>\n\n\[compaction\]/);
    expect(m.content).toMatch(/Already pinned[\s\S]*ship it/);
  });
});

describe('shortenMessages', () => {
  const size = (m: Message) => {
    const sent = asSent(m, 'm');
    return sent.content.length + (sent.tool_calls ? JSON.stringify(sent.tool_calls).length : 0);
  };
  const total = (ms: Message[]) => ms.reduce((a, m) => a + size(m), 0);
  const len = (t: string) => t.length;
  /** The messages as a request carries them, and what was left out; the messages themselves must stay whole. */
  const shorten = (msgs: Message[], room: number) => {
    const { messages, left } = shortenMessages(msgs, room, size, len, 'm');
    expect(messages.map((m) => m.content)).toEqual(msgs.map((m) => m.content));
    expect(messages.map((m) => m.tool_calls)).toEqual(msgs.map((m) => m.tool_calls));
    return { messages: messages.map((m) => asSent(m, 'm')), left, stored: messages };
  };
  const CUT = /\n\[… \d+ characters left out …\]\n/;

  it('cuts the longest texts, keeping their start and end, and leaves the short ones as they are', () => {
    const msgs = [tool(`HEAD${'t'.repeat(3000)}TAIL`), reply('short'), tool(`${'u'.repeat(5000)} the end`)];
    const { messages, left, stored } = shorten(msgs, 2000);
    expect(total(messages)).toBeLessThanOrEqual(2000);
    expect(messages[0].content).toMatch(/^HEADt+\n\[… \d+ characters left out …\]\nt+TAIL$/);
    expect(stored[1]).toBe(msgs[1]);
    expect(messages[2].content).toMatch(/^u+[\s\S]*u+ the end$/);
    expect(left).toHaveLength(2);
    expect(left[1]).toMatchObject({ of: 5008, chars: 5008 - messages[2].content.length });
    // The one that fits by itself is not cut for the sake of the other.
    expect(shorten([tool('t'.repeat(300)), msgs[2]], 2000).left).toHaveLength(1);
  });

  it("cuts the owner's words last, and only by what is still too much", () => {
    const asked = `Q: why? ${'q'.repeat(1500)} the end`;
    const msgs = [user(asked), reply('r'.repeat(900)), tool('t'.repeat(1400))];
    const { messages, left } = shorten(msgs, 2400);
    expect(total(messages)).toBeLessThanOrEqual(2400);
    expect(messages[0].content).toBe(asked);
    expect(left.map((l) => l.name)).toEqual(['a reply', 'the output of read_file']);
    // Not even the shortest of everything else makes enough room: now the message has to give the rest.
    const tight = shorten(msgs, 1000);
    expect(total(tight.messages)).toBeLessThanOrEqual(1000);
    expect(tight.messages[0].content).toMatch(/^Q: why\? q+[\s\S]*q+ the end$/);
    expect(tight.messages[0].content.length).toBeGreaterThan(600);
    expect(tight.left.map((l) => l.name)).toContain('your message');
  });

  it('starts from the whole texts again when it cuts a second time', () => {
    const msgs = [user('go'), tool('t'.repeat(5000))];
    const once = shorten(msgs, 2000);
    const twice = shorten(once.stored, 1000);
    expect(twice.messages[1].content.match(new RegExp(CUT, 'g'))).toHaveLength(1);
    expect(shorten(twice.stored, 9000)).toMatchObject({ messages: msgs, left: [] });
  });

  it('never cuts the summary or the project files in front of a message', () => {
    const files = `<project_files>\n${'f'.repeat(400)}\n</project_files>\n\n`;
    const lead = withSummary('Task: ship it', files);
    const { messages } = shorten([user(`${lead}${'u'.repeat(5000)}`)], 1500);
    expect(messages[0].content.startsWith(`${lead}uuu`)).toBe(true);
    expect(total(messages)).toBeLessThanOrEqual(1500);
  });

  it("cuts what quail added to a message before the owner's words, and keeps its tags in pairs", () => {
    const file = (name: string, n: number) => `<file path="${name}">\n${'f'.repeat(n)}\n</file>`;
    const web = `<web_results query="q">\n${'w'.repeat(3000)}\n</web_results>\nUse them.\n\n`;
    const asked = `what is this? ${'q'.repeat(700)}`;
    const content = `${web}${withAttached(asked, [file('a.ts', 3000), file('b.ts', 40), file('c.ts', 3000)])}`;
    const { messages, left } = shorten([user(content)], 2200);
    const cut = '[wf]+\\n\\[… \\d+ characters left out …\\]\\n[wf]+';
    expect(messages[0].content).toMatch(
      new RegExp(
        `^<web_results query="q">\n${cut}\n</web_results>\nUse them\\.\n\n${asked.replace('?', '\\?')}\n\n<attached_files>\n<file path="a.ts">\n${cut}\n</file>\n<file path="b.ts">\nf{40}\n</file>\n<file path="c.ts">\n${cut}\n</file>\n</attached_files>$`,
      ),
    );
    expect(total(messages)).toBeLessThanOrEqual(2200);
    expect(stripContext(messages[0].content)).toBe(asked);
    expect(left.map((l) => l.name)).toEqual([
      'the web results',
      'a file attached to your message',
      'a file attached to your message',
    ]);
  });

  it('cuts the arguments of a long call, leaving its path and shape', () => {
    const write: Message = {
      role: 'assistant',
      content: '',
      tool_calls: [{ function: { name: 'write_file', arguments: { path: 'a.ts', content: 'c'.repeat(5000) } } }],
    };
    const { messages, left } = shorten([user('go'), write], 1000);
    const args = messages[1].tool_calls![0].function.arguments;
    expect(args.path).toBe('a.ts');
    expect(args.content).toMatch(CUT);
    expect(left.map((l) => l.name)).toEqual(['a write_file call']);
  });

  it.each([
    ['code', 'const total = items.reduce((sum, item) => sum + item.price, 0);\n'],
    ['prose', 'The quick brown fox jumps over the lazy dog and runs away from it. '],
  ])('with real sizes, fills the room and no more, and keeps the owner’s words, next to a long call: %s', (_, line) => {
    const sizeOf = messageTokens('m', 'preserve');
    const tokens = (text: string) => estimateTokens(text, { model: 'm' });
    const write = (content: string): Message => ({
      role: 'assistant',
      content: '',
      tool_calls: [{ function: { name: 'write_file', arguments: { path: 'a.ts', content } } }],
    });
    const asked = 'Why does the total come out wrong for a long list? '.repeat(580);
    const msgs = [write(line.repeat(99_000 / line.length)), tool('ok', 'write_file'), user(asked)];
    for (const room of [12_000, 20_000, 30_000]) {
      const { messages, left } = shortenMessages(msgs, room, sizeOf, tokens, 'm');
      const sent = messages.map((m) => asSent(m, 'm'));
      const size = sent.reduce((a, m) => a + sizeOf(m), 0);
      expect(size).toBeLessThanOrEqual(room);
      expect(size).toBeGreaterThan(room * 0.8);
      expect(sent[2].content).toBe(asked);
      expect(left.map((l) => l.name)).toEqual(['a write_file call']);
    }
  });

  it('does not cut an emoji in half', () => {
    const { messages } = shorten([user('🐦'.repeat(3000))], 1001);
    expect(messages[0].content).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  });

  it('names the largest losses first, and counts the rest', () => {
    const cut = (name: string, chars: number) => ({ name, chars, of: 10_000 });
    const left = [cut('a reply', 10), cut('the output of grep', 9000), cut('a write_file call', 500), cut('x', 5)];
    expect(leftOutNotice(left, 'm', 8192)).toBe(
      "Too long for m's context window (8,192 tokens), so quail left out the middle of the output of grep (9,000 of 10,000 characters), a write_file call (500 of 10,000 characters), a reply (10 of 10,000 characters) and 1 more.",
    );
  });
});

describe('keptTurns', () => {
  it('drops older tool output, keeps the last three results, and replaces the summary', () => {
    const big = 'y'.repeat(400);
    const tail = [user(withSummary('old', 'task')), tool(big), tool(big), tool(big), tool(big)];
    const out = keptTurns(tail, 'new', chars);
    expect(out[0].content).toBe(withSummary('new', 'task'));
    expect(out[1].content).toMatch(/^\[output removed during compaction \(1 lines\)/);
    expect(out.slice(2).map((m) => m.content)).toEqual([big, big, big]);
  });
});

describe("the user's answer to a question", () => {
  const long = `The user chose these options:\n- ${'one long option '.repeat(30)}`;
  // Asked by its name, by another spelling of it, and through call_tool, which the result's first line says.
  const answers = [tool(long, 'ask_user'), tool(long, 'Ask_User'), tool(`(ran as ask_user)\n${long}`, 'call_tool')];

  it('is never removed or digested: nothing can fetch it again but asking the user twice', () => {
    const tail = [user(withSummary('old', 'task')), ...answers, tool(long), tool('a'), tool('b'), tool('c')];
    const kept = keptTurns(tail, 'new', chars);
    expect(kept.slice(1, 4).map((m) => m.content)).toEqual(answers.map((m) => m.content));
    expect(isCompacted(kept[4].content)).toBe(true);
    expect(oldToolOutput(tail, { keep: 3, big: (m) => m.content.length >= 200 })).toEqual([4]);
  });
});

describe('pinned facts', () => {
  const none = { task: '', constraints: [], decisions: [], files: [], progress: '' };
  it('keeps constraints written in a non-Latin script', () => {
    const r = mergePinned(none, { ...none, constraints: ['Отвечай только по-русски', '只用中文回答'] });
    expect(r.constraints).toEqual(['Отвечай только по-русски', '只用中文回答']);
  });
  it('keeps two facts that differ only by a symbol', () => {
    const r = mergePinned(
      { ...none, decisions: ['Write the new module in C'] },
      { ...none, decisions: ['Write the new module in C++'] },
    );
    expect(r.decisions).toEqual(['Write the new module in C', 'Write the new module in C++']);
  });
  it('keeps facts that differ only by a combining vowel sign', () => {
    const r = mergePinned({ ...none, constraints: ['कि'] }, { ...none, constraints: ['की', 'ไม้', 'ไม่'] });
    expect(r.constraints).toEqual(['कि', 'की', 'ไม้', 'ไม่']);
  });
  it('still merges case and punctuation-only duplicates', () => {
    const r = mergePinned({ ...none, constraints: ['Use tabs.'] }, { ...none, constraints: ['use TABS!'] });
    expect(r.constraints).toEqual(['Use tabs.']);
  });
  it('counts a repeated fact as the newest, so the limit drops one the new summary left out', () => {
    const rules = Array.from({ length: 11 }, (_, i) => `rule ${i}`);
    const old = { ...none, constraints: ['Never touch the public API', ...rules] };
    const r = mergePinned(old, { ...none, constraints: ['never touch the public API', 'Use tabs'] });
    expect(r.constraints).toEqual([...rules.slice(1), 'Never touch the public API', 'Use tabs']);
    const files = Array.from({ length: 20 }, (_, i) => ({ path: `f${i}.ts`, note: '' }));
    const again = [
      { path: 'f0.ts', note: 'changed' },
      { path: 'new.ts', note: '' },
    ];
    expect(mergePinned({ ...none, files }, { ...none, files: again }).files).toEqual([...files.slice(2), ...again]);
  });
  it.each([
    ['a trailing comma', '{"task":"T","constraints":["Never touch the API",],"progress":"one two",}', 'one two'],
    ['a raw line break', '{"task":"T","constraints":["Never touch the API"],"progress":"one\n\ttwo"}', 'one\n\ttwo'],
  ])('reads a summary with %s as facts', (_, raw, progress) => {
    expect(parsePinned(raw)).toEqual({ ...none, task: 'T', constraints: ['Never touch the API'], progress });
  });
  it('does not read a summary that was cut off as facts', () => {
    expect(parsePinned('{"task":"T","files":[{"path":"a.ts","note":""},{"path":"b')).toBeUndefined();
  });
});
