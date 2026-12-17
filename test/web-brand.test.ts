import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Connection } from '../web/src/connection';
import { applyFrame, type Conversations, emptyConversation, withPhase } from '../web/src/store';
import {
  CODE_SUGGESTIONS,
  EmptyConversation,
  SUGGESTIONS,
  SuggestionChips,
  Suggestions,
  suggestionsFor,
  WORK_SUGGESTIONS,
} from '../web/src/views/Brand';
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
    // The model by its short name, as the model buttons name it, with the id it is routed on in its tooltip.
    expect(card).toMatch(/>code · <span tabindex="0"[^>]*>Qwen 3 Coder<\/span>/);
    expect(card).toMatch(/<span id="[^"]+" hidden="" data-astryx-tooltip-description="">qwen3-coder<\/span>/);
    expect(card).toContain('<bdi>/srv/projects/parser</bdi>');
    expect(card).toContain('Ask Quail something, or type / for commands.');
    for (const text of CODE_SUGGESTIONS) expect(card).toContain(text);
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
  it('are the general prompts in order, as buttons in a labelled list', () => {
    const out = html(createElement(Suggestions, { onPick: () => {} }));
    expect(out).toMatch(/<ul aria-label="Suggested prompts"/);
    const labels = [...out.matchAll(/<button[^>]*><span[^>]*>([^<]*)<\/span><\/button>/g)].map((m) => m[1]);
    expect(labels).toEqual(SUGGESTIONS);
    expect(SUGGESTIONS).toEqual(['what did we work on last week?', 'search the web for … and cite what you find']);
    expect(out).not.toContain('aria-disabled');
  });

  it('are prompts in every mode, never a command: Recent and Conversations reopen a conversation', () => {
    for (const mode of [undefined, 'chat', 'code', 'work', 'ask']) {
      for (const text of suggestionsFor(mode)) expect(text, mode).not.toMatch(/^\//);
    }
  });

  it('gives Code its own prompts, as Work has, and every other mode the general ones', () => {
    expect(CODE_SUGGESTIONS).toEqual([
      'find the failing test here and fix it',
      'explain how … works in this repo',
      'review my uncommitted changes',
    ]);
    expect(suggestionsFor('code')).toBe(CODE_SUGGESTIONS);
    expect(suggestionsFor('work')).toBe(WORK_SUGGESTIONS);
    for (const mode of [undefined, 'chat', 'ask']) expect(suggestionsFor(mode), mode).toBe(SUGGESTIONS);
    // Code's prompts are about the code in front of it: none asks for last week or a web search.
    expect(CODE_SUGGESTIONS).not.toContain('what did we work on last week?');
    expect(CODE_SUGGESTIONS).not.toContain('search the web for … and cite what you find');
    // Chat has no files, so fixing a failing test is Code's alone.
    expect(SUGGESTIONS).not.toContain('find the failing test here and fix it');
  });

  it('can be disabled all at once', () => {
    const out = html(createElement(Suggestions, { onPick: () => {}, disabled: true }));
    expect(count(out, '<button type="button" aria-disabled="true"')).toBe(SUGGESTIONS.length);
  });
});

describe("home's suggestion chips", () => {
  const chips = (props: Partial<Parameters<typeof SuggestionChips>[0]> = {}) =>
    html(createElement(SuggestionChips, { onPick: () => {}, onBriefing: () => {}, ...props }));
  /** Each chip's button, as markup, in order. */
  const buttons = (out: string) => out.match(/<button\b.*?<\/button>/g) ?? [];
  /** A chip's words: its markup with the tags taken out. */
  const words = (button: string) => button.replace(/<[^>]*>/g, '').replace(/&#x27;/g, "'");

  it("are one labelled row of buttons, today's briefing first, then the mode's prompts", () => {
    for (const mode of [undefined, 'code', 'work']) {
      const out = chips({ mode });
      expect(out).toMatch(/^<ul aria-label="Suggestions" class="suggestion-chips">/);
      expect(out.match(/<li>/g)).toHaveLength(buttons(out).length);
      expect(buttons(out).map(words)).toEqual(["Today's briefing", ...suggestionsFor(mode)]);
    }
    expect(badNesting(chips())).toEqual([]);
  });

  it("draws each chip as a secondary button in Astryx's own rounded shape, led by one muted icon", () => {
    for (const button of buttons(chips())) {
      expect(button).toMatch(/^<button[^>]*class="[^"]*\bastryx-button\b/);
      expect(button).not.toMatch(/\bpix-[lms]\b/);
      expect(button).toContain('data-variant="secondary"');
      expect(button.match(/<svg\b/g), button).toHaveLength(1);
      expect(button).toMatch(/<svg[^>]*class="[^"]*\bsuggestion-icon\b[^"]*"[^>]*aria-hidden="true"/);
      // The icon is decoration: the chip is named by its words.
      expect(button.indexOf('<svg')).toBeLessThan(button.indexOf(words(button).slice(0, 5)));
    }
  });

  it('can be disabled all at once', () => {
    const out = chips({ disabled: true });
    expect(buttons(out).every((b) => b.includes('aria-disabled="true"'))).toBe(true);
    expect(chips()).not.toContain('aria-disabled');
  });

  it('opens the briefing from its own chip, and hands a prompt to the composer from the rest', () => {
    const picked: string[] = [];
    let briefings = 0;
    const tree = SuggestionChips({ onPick: (t) => picked.push(t), onBriefing: () => void briefings++ });
    /** The buttons in the tree, by their labels, without rendering. */
    const pressable = (node: unknown): { label: string; onClick: () => void }[] => {
      if (Array.isArray(node)) return node.flatMap(pressable);
      if (!node || typeof node !== 'object' || !('props' in node)) return [];
      const props = (node as { props: Record<string, unknown> }).props;
      const here =
        typeof props.onClick === 'function' ? [props as unknown as { label: string; onClick: () => void }] : [];
      return [...here, ...pressable(props.children)];
    };
    const [briefing, ...prompts] = pressable(tree);
    briefing.onClick();
    expect(briefings).toBe(1);
    expect(picked).toEqual([]);
    for (const prompt of prompts) prompt.onClick();
    expect(picked).toEqual(SUGGESTIONS);
    expect(briefings).toBe(1);
  });
});

describe('the conversation page', () => {
  const connection = {
    onEvent: () => () => {},
    request: () => new Promise(() => {}),
    engineVersion: '0.4.0',
  } as unknown as Connection;
  /** The page for a hand-built state, caught up unless it says not, its phase worked out as the store would. */
  const page = (built: ReturnType<typeof emptyConversation>, caughtUp = true) => {
    const state = withPhase({ ...built, caughtUp }, 's');
    const conversations = { subscribe: () => () => {}, get: () => state, resets: () => 0 } as unknown as Conversations;
    return html(createElement(Conversation, { connection, conversations, sessionId: 's' }));
  };

  it('greets an empty conversation with the bird, a line and the prompts', () => {
    const out = page(emptyConversation({ mode: 'ask' }));
    expect(count(out, 'pixel-quail')).toBe(1);
    expect(count(out, 'pixel-egg')).toBe(0);
    expect(out).toContain('Quail v');
    expect(out).toContain('ask');
    expect(out).toContain('Ask Quail something, or type / for commands.');
    for (const text of SUGGESTIONS) expect(out).toContain(text);
    expect(out).not.toContain('<main');
    expect(badNesting(out)).toEqual([]);
  });

  it('shows no welcome while a reopened conversation has not caught up with its history', () => {
    const out = page(emptyConversation({ mode: 'ask' }), false);
    expect(count(out, 'pixel-quail')).toBe(0);
    expect(out).not.toContain('Ask Quail something');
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

  describe('the top row', () => {
    /** The top row and what comes after it in the chat area. */
    const corner =
      /^<div class="conversation-only"><div class="chat-area"><div class="chat-corner"><div class="chat-heading">(?:(?!<\/div>).)*<\/div><\/div><div class="conversation">/;

    it('holds the title in a row of its own above the conversation, with no egg in the corner', () => {
      const out = page(emptyConversation({ mode: 'ask' }));
      expect(out).toMatch(corner);
      expect(out).not.toContain('egg-sm');
      expect(out).not.toContain('bird-and-egg');
    });

    it('stays there once the transcript has something in it, outside the part that scrolls', () => {
      const out = page({ ...emptyConversation(), outputs: ['The help text'] });
      expect(out).toMatch(corner);
      expect(count(out, 'pixel-egg')).toBe(0);
      // The transcript and the command's output are inside the conversation, which starts after the row closes.
      expect(out.indexOf('The help text')).toBeGreaterThan(out.indexOf('<div class="conversation">'));
    });
  });

  it('shows the busy line while quail works, but not while an approval waits', () => {
    const frame = (seq: number, line: object) =>
      ({ sessionId: 's', seq, ...line }) as unknown as Parameters<typeof applyFrame>[1];
    const user = applyFrame(
      emptyConversation({ busy: true }),
      frame(1, { line: { kind: 'user', text: 'hello', turnId: 't' } }),
      0,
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
