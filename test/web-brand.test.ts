import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Connection } from '../web/src/connection';
import { applyFrame, type Conversations, emptyConversation } from '../web/src/store';
import { EmptyConversation, SUGGESTIONS, Suggestions } from '../web/src/views/Brand';
import { Conversation } from '../web/src/views/Conversation';

const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);
const count = (out: string, needle: string | RegExp) =>
  typeof needle === 'string' ? out.split(needle).length - 1 : (out.match(needle) ?? []).length;

describe('the empty conversation', () => {
  const facts = { version: '0.4.0', mode: 'code', model: 'qwen3-coder', cwd: '/srv/projects/parser' };
  const card = html(createElement(EmptyConversation, { ...facts, onPick: () => {} }));

  it('holds the large quail alone (the egg is in the corner of the chat area), and no wordmark or ground strip', () => {
    // The start screens share one bird: the quail drawn for this size, which chirps when it is pointed at.
    expect(count(card, 'pixel-quail')).toBe(1);
    expect(card).toMatch(/<svg class="pixel-art pixel-quail quail-lg"/);
    expect(card).toMatch(/<button type="button" class="home-bird-button" aria-label="Say hello to the quail">/);
    expect(card).not.toContain('pixel-sprite');
    expect(card).not.toContain('pixel-egg');
    expect(card).not.toContain('bird-and-egg');
    for (const gone of ['pixel-wordmark', 'step-gradient', 'brand-card']) expect(card).not.toContain(gone);
  });

  it('shows the version, mode and model, the folder, the line and the prompts', () => {
    expect(card).toContain('Quail v0.4.0');
    expect(card).toContain('code · qwen3-coder');
    expect(card).toContain('<bdi>/srv/projects/parser</bdi>');
    expect(card).toContain('Ask Quail something, or type / for commands.');
    for (const text of SUGGESTIONS) expect(card).toContain(text);
    expect(badNesting(card)).toEqual([]);
  });

  it('leaves out what it does not know', () => {
    const bare = html(createElement(EmptyConversation, { onPick: () => {} }));
    expect(bare).toContain('>Quail<');
    expect(bare).not.toContain('Quail v');
    expect(bare).not.toContain('·');
    expect(bare).not.toContain('<bdi>');
    const modeOnly = html(createElement(EmptyConversation, { mode: 'ask', onPick: () => {} }));
    expect(modeOnly).toContain('ask');
    expect(modeOnly).not.toContain('·');
  });
});

describe('the suggestions', () => {
  it('are the four prompts in order, as buttons in a labelled list', () => {
    const out = html(createElement(Suggestions, { onPick: () => {} }));
    expect(out).toMatch(/<ul aria-label="Suggested prompts"/);
    const labels = [...out.matchAll(/<button[^>]*><span[^>]*>([^<]*)<\/span><\/button>/g)].map((m) => m[1]);
    expect(labels).toEqual(SUGGESTIONS);
    expect(SUGGESTIONS).toHaveLength(4);
    expect(out).not.toContain('aria-disabled');
  });

  it('can be disabled all at once', () => {
    const out = html(createElement(Suggestions, { onPick: () => {}, disabled: true }));
    expect(count(out, '<button type="button" aria-disabled="true"')).toBe(4);
  });
});

describe('the conversation page', () => {
  const connection = {
    onEvent: () => () => {},
    request: () => new Promise(() => {}),
    engineVersion: '0.4.0',
  } as unknown as Connection;
  const page = (state: ReturnType<typeof emptyConversation>) => {
    const conversations = { subscribe: () => () => {}, get: () => state, resets: () => 0 } as unknown as Conversations;
    return html(createElement(Conversation, { connection, conversations, sessionId: 's' }));
  };

  it('greets an empty conversation with the bird, a line and the prompts', () => {
    const out = page(emptyConversation({ mode: 'ask' }));
    expect(count(out, 'pixel-quail')).toBe(1);
    expect(count(out, 'pixel-egg')).toBe(1);
    expect(out).toContain('Quail v');
    expect(out).toContain('ask');
    expect(out).toContain('Ask Quail something, or type / for commands.');
    for (const text of SUGGESTIONS) expect(out).toContain(text);
    expect(out).not.toContain('<main');
    expect(badNesting(out)).toEqual([]);
  });

  it('keeps the busy line, beside the welcome, before the first block arrives', () => {
    const out = page(emptyConversation({ busy: true }));
    expect(out).toContain('class="busy-line" role="status"');
    expect(count(out, 'pixel-quail')).toBe(1);
  });

  it('drops the welcome once a command has printed something', () => {
    const out = page({ ...emptyConversation(), outputs: ['The help text'] });
    expect(out).toContain('The help text');
    expect(out).not.toContain('pixel-quail');
    expect(out).not.toContain('Ask Quail something');
  });

  describe('the egg', () => {
    /** The corner and what comes after it in the chat area. */
    const corner =
      /^<div class="conversation-only"><div class="chat-area"><div class="chat-corner"><canvas class="pixel-egg egg-sm"[^>]*aria-hidden="true"><\/canvas><\/div><div class="conversation">/;

    it('spins in the top right corner of the chat area, in a row of its own above the conversation', () => {
      const out = page(emptyConversation({ mode: 'ask' }));
      expect(out).toMatch(corner);
      expect(count(out, 'pixel-egg')).toBe(1);
      expect(out).not.toContain('bird-and-egg');
    });

    it('stays there once the transcript has something in it, outside the part that scrolls', () => {
      const out = page({ ...emptyConversation(), outputs: ['The help text'] });
      expect(out).toMatch(corner);
      expect(count(out, 'pixel-egg')).toBe(1);
      // The transcript and the command's output are inside the conversation, which starts after the corner closes.
      expect(out.indexOf('The help text')).toBeGreaterThan(out.indexOf('<div class="conversation">'));
    });
  });

  it('shows the busy line while quail works, but not while an approval waits', () => {
    const frame = (seq: number, line: object) =>
      ({ sessionId: 's', seq, ...line }) as unknown as Parameters<typeof applyFrame>[1];
    const user = applyFrame(
      emptyConversation({ busy: true }),
      frame(1, { line: { kind: 'user', text: 'hello', turnId: 't' } }),
    );
    // If the frame shape above is not the reducer's, fall back to a hand-built state.
    const withUser = {
      ...emptyConversation({ busy: true }),
      transcript: { ...user.transcript, blocks: [{ id: 'u', kind: 'user' as const, turnId: 't', text: 'hello' }] },
    };
    const busy = page(withUser);
    expect(busy).toContain('class="busy-line" role="status"');
    expect(busy).not.toContain('pixel-sprite');
    expect(busy).not.toContain('<main');
    const waiting = page({
      ...withUser,
      transcript: {
        ...withUser.transcript,
        blocks: [
          ...withUser.transcript.blocks,
          {
            id: 't:2',
            kind: 'approval' as const,
            turnId: 't',
            decisionId: 'd',
            tool: 'run_command',
            label: 'ls',
            risk: 'exec' as const,
            preview: '',
            choices: ['yes', 'no'] as never,
          },
        ],
      },
    });
    expect(waiting).not.toContain('busy-line');
  });
});

/** Block elements found inside an inline or paragraph one: the nesting browsers reject. */
function badNesting(markup: string): string[] {
  const inline = new Set(['p', 'span', 'label', 'a', 'button']);
  const block = new Set(['form', 'ol', 'ul', 'div', 'section', 'h2', 'h3', 'textarea']);
  const stack: string[] = [];
  const bad: string[] = [];
  for (const m of markup.matchAll(/<(\/?)([a-z0-9]+)\b[^>]*?(\/?)>/g)) {
    const [, close, tag, selfClose] = m;
    if (['input', 'br', 'img', 'hr', 'svg', 'path', 'rect', 'circle'].includes(tag) || selfClose) continue;
    if (close) {
      stack.length = Math.max(0, stack.lastIndexOf(tag));
      continue;
    }
    const parent = stack.find((t) => inline.has(t));
    if (parent && block.has(tag)) bad.push(`<${tag}> in <${parent}>`);
    stack.push(tag);
  }
  return bad;
}
