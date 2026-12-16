import type { Message } from 'ollama';
import { describe, expect, it } from 'vitest';
import {
  compactionNeed,
  compactionPoint,
  dropOldToolOutput,
  keepFrom,
  keptTurns,
  mergePinned,
  withSummary,
} from '../src/agent/compaction';
import { DEFAULTS } from '../src/config';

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

describe('dropOldToolOutput', () => {
  it('replaces older large results with a note and counts what it freed', () => {
    const big = 'x\n'.repeat(150);
    const msgs = [user('go'), tool(big), tool('small'), tool(big)];
    const { messages, freed } = dropOldToolOutput(msgs, 1, (t) => t.length);
    expect(freed).toBe(big.length);
    expect(messages[1].content).toBe(
      '[output removed to free context (151 lines) — call read_file again if you still need it]',
    );
    expect(messages[2].content).toBe('small');
    expect(messages[3].content).toBe(big);
  });

  it('leaves results that were already removed alone', () => {
    const note = `[output removed to free context (1 lines)${'.'.repeat(300)}`;
    const { freed } = dropOldToolOutput([tool(note), tool('last')], 1, (t) => t.length);
    expect(freed).toBe(0);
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
});
