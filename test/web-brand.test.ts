import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Connection } from '../web/src/connection';
import { applyFrame, type Conversations, emptyConversation } from '../web/src/store';
import { BrandCard, SUGGESTIONS, Suggestions } from '../web/src/views/Brand';
import { Conversation } from '../web/src/views/Conversation';

const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);
const count = (out: string, needle: string | RegExp) =>
  typeof needle === 'string' ? out.split(needle).length - 1 : (out.match(needle) ?? []).length;

describe('the brand card', () => {
  const facts = { version: '0.4.0', mode: 'code', model: 'qwen3-coder', cwd: '/srv/projects/parser' };
  const card = html(createElement(BrandCard, facts));

  it('holds the bird, the wordmark, the egg and the ground strip once each', () => {
    expect(count(card, 'class="pixel-sprite"')).toBe(1);
    expect(count(card, 'class="pixel-wordmark"')).toBe(1);
    expect(count(card, '<canvas class="pixel-egg"')).toBe(1);
    expect(count(card, 'class="step-gradient"')).toBe(1);
    expect(card).toContain('class="brand-card scale-4"');
    expect(card).not.toContain('style=');
  });

  it('shows the version, mode, model and folder the terminal card shows', () => {
    expect(card).toContain('<span class="brand-version">v0.4.0</span>');
    expect(card).toMatch(/<strong class="brand-mode">code<\/strong>/);
    expect(card).toContain('<span class="brand-model"><bdi>qwen3-coder</bdi></span>');
    expect(card).toContain('<span class="brand-dot" aria-hidden="true"> · </span>');
    expect(card).toContain('<p class="brand-cwd"><bdi>/srv/projects/parser</bdi></p>');
  });

  it('leaves out what it does not know', () => {
    const bare = html(createElement(BrandCard));
    for (const cls of ['brand-status', 'brand-cwd', 'brand-version', 'brand-tagline']) expect(bare).not.toContain(cls);
  });
});

describe('the suggestions', () => {
  it('are the four prompts in order, as buttons in a labelled list', () => {
    const out = html(createElement(Suggestions, { onPick: () => {} }));
    expect(out).toContain('<ul class="suggestions" aria-label="Suggested prompts">');
    const labels = [...out.matchAll(/<button[^>]*>.*?<\/span>([^<]*)<\/button>/g)].map((m) => m[1]);
    expect(labels).toEqual(SUGGESTIONS);
    expect(SUGGESTIONS).toHaveLength(4);
    expect(count(out, '<span class="prompt-glyph" aria-hidden="true">›</span>')).toBe(4);
    expect(out).not.toContain('disabled');
  });

  it('can be disabled all at once', () => {
    const out = html(createElement(Suggestions, { onPick: () => {}, disabled: true }));
    expect(count(out, 'disabled=""')).toBe(4);
  });
});

describe('the conversation page', () => {
  const connection = { onEvent: () => () => {}, request: () => new Promise(() => {}) } as unknown as Connection;
  const page = (state: ReturnType<typeof emptyConversation>) => {
    const conversations = { subscribe: () => () => {}, get: () => state } as unknown as Conversations;
    return html(createElement(Conversation, { connection, conversations, sessionId: 's' }));
  };

  it('greets an empty conversation with the card, a line and the prompts', () => {
    const out = page(emptyConversation({ mode: 'ask' }));
    expect(out).toContain('class="brand-card scale-4"');
    expect(out).toContain('<strong class="brand-mode">ask</strong>');
    expect(out).toContain('Ask quail something, or type / for commands.');
    for (const text of SUGGESTIONS) expect(out).toContain(text);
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
    expect(busy).not.toContain('brand-card');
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
