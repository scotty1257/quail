import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Connection } from '../web/src/connection';
import { applyFrame, type Conversations, emptyConversation, withPhase } from '../web/src/store';
import {
  CODE_SUGGESTIONS,
  EmptyConversation,
  emptyLine,
  SUGGESTIONS,
  SuggestionChips,
  suggestionsFor,
  WORK_SUGGESTIONS,
} from '../web/src/views/Brand';
import { Conversation } from '../web/src/views/Conversation';

const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);
const count = (out: string, needle: string | RegExp) =>
  typeof needle === 'string' ? out.split(needle).length - 1 : (out.match(needle) ?? []).length;

describe('the empty conversation', () => {
  it('is one short line in the display face, and nothing else: no bird, facts or prompts', () => {
    const card = html(createElement(EmptyConversation, { mode: 'code' }));
    expect(card).toBe('<div class="empty-conversation"><p class="empty-line">What are we building?</p></div>');
    expect(badNesting(card)).toEqual([]);
  });

  it("says what each mode is for, in quail's voice: a question, sentence case, the serif's own apostrophe", () => {
    expect(emptyLine('code')).toBe('What are we building?');
    expect(emptyLine('work')).toBe('What are we writing?');
    expect(emptyLine('ask')).toBe('What would you like to know?');
    for (const mode of ['chat', undefined]) expect(emptyLine(mode), mode).toBe('What’s on your mind?');
    // Short enough for one line of the display face on a phone.
    for (const mode of ['code', 'work', 'ask', 'chat']) expect(emptyLine(mode).length, mode).toBeLessThanOrEqual(28);
  });
});

describe('the suggestions', () => {
  it('are the general prompts in order', () => {
    expect(SUGGESTIONS).toEqual(['what did we work on last week?', 'search the web for … and cite what you find']);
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
});

describe("home's suggestion chips", () => {
  const chips = (props: Partial<Parameters<typeof SuggestionChips>[0]> = {}) =>
    html(createElement(SuggestionChips, { onPick: () => {}, onBriefing: () => {}, ...props }));
  /** Each chip's button, as markup, in order. */
  const buttons = (out: string) => out.match(/<button\b.*?<\/button>/g) ?? [];
  /** A chip's words: its markup with the tags taken out. */
  const words = (button: string) => button.replace(/<[^>]*>/g, '').replace(/&#x27;/g, "'");

  it("are one labelled row of buttons, today's briefing first, then the mode's prompts", () => {
    for (const mode of [undefined, 'chat', 'work', 'ask']) {
      const out = chips({ mode });
      expect(out).toMatch(/^<ul aria-label="Suggestions" class="suggestion-chips">/);
      expect(out.match(/<li>/g)).toHaveLength(buttons(out).length);
      expect(buttons(out).map(words)).toEqual(["Today's briefing", ...suggestionsFor(mode)]);
    }
    expect(badNesting(chips())).toEqual([]);
  });

  it("leaves today's briefing out in Code, which is for a project, and shows only Code's prompts", () => {
    const out = chips({ mode: 'code' });
    expect(buttons(out).map(words)).toEqual(suggestionsFor('code'));
    expect(out.match(/<li>/g)).toHaveLength(buttons(out).length);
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
  /** A conversation in which a slash command printed `markdown`. */
  const printed = (markdown: string) =>
    applyFrame(
      emptyConversation(),
      { sessionId: 's', seq: 1, controller: { kind: 'command.output', markdown } } as unknown as Parameters<
        typeof applyFrame
      >[1],
      0,
    );
  const page = (built: ReturnType<typeof emptyConversation>, caughtUp = true) => {
    const state = withPhase({ ...built, caughtUp }, 's');
    const conversations = { subscribe: () => () => {}, get: () => state, resets: () => 0 } as unknown as Conversations;
    return html(createElement(Conversation, { connection, conversations, sessionId: 's' }));
  };

  it("greets an empty conversation with its mode's line over the composer, and no bird, version or prompts", () => {
    const out = page(emptyConversation({ mode: 'ask' }));
    expect(out).toContain('<p class="empty-line">What would you like to know?</p>');
    // The line comes first, then the composer: the stylesheet centres the two together.
    expect(out.indexOf('empty-line')).toBeLessThan(out.indexOf('<div class="dock"'));
    for (const gone of ['pixel-quail', 'pixel-egg', 'Quail v', 'Suggested prompts', ...SUGGESTIONS]) {
      expect(out, gone).not.toContain(gone);
    }
    expect(out).not.toContain('<main');
    expect(badNesting(out)).toEqual([]);
  });

  it('shows no welcome while a reopened conversation has not caught up with its history', () => {
    const out = page(emptyConversation({ mode: 'ask' }), false);
    expect(out).not.toContain('empty-conversation');
  });

  it('marks the conversation empty exactly while it greets, which is what the stylesheet centres it by', () => {
    const marked = (out: string) => /<div class="conversation"[^>]* data-empty=""/.test(out);
    const greets = (out: string) => out.includes('empty-conversation');
    const pages = {
      empty: page(emptyConversation()),
      busy: page(emptyConversation({ busy: true })),
      replaying: page(emptyConversation(), false),
      printed: page(printed('The help text')),
    };
    const states = Object.fromEntries(Object.entries(pages).map(([name, out]) => [name, [greets(out), marked(out)]]));
    expect(states).toEqual({
      empty: [true, true],
      busy: [true, true],
      replaying: [false, false],
      printed: [false, false],
    });
  });

  it('keeps the busy line, beside the welcome, before the first block arrives', () => {
    const out = page(emptyConversation({ busy: true }));
    expect(out).toContain('class="busy-line" role="status"');
    expect(count(out, 'empty-line')).toBe(1);
  });

  it('drops the welcome once a command has printed something', () => {
    const out = page(printed('The help text'));
    expect(out).toContain('The help text');
    expect(out).not.toContain('empty-conversation');
  });

  describe('the top row', () => {
    /** The top row (Back and Forward, the title, then its buttons) and what comes after it in the chat area. */
    const corner =
      /^<div class="conversation-only"><div class="chat-area"><div class="chat-corner">(?:(?!<\/div>).)*<div class="chat-heading">(?:(?!<\/div>).)*<\/div>(?:(?!<\/?div).)*<\/div><div class="conversation"[^>]*>/;

    it('holds the title in a row of its own above the conversation, with no egg in the corner', () => {
      const out = page(emptyConversation({ mode: 'ask' }));
      expect(out).toMatch(corner);
      expect(out).not.toContain('egg-sm');
      expect(out).not.toContain('bird-and-egg');
    });

    it('stays there once the transcript has something in it, outside the part that scrolls', () => {
      const out = page(printed('The help text'));
      expect(out).toMatch(corner);
      expect(count(out, 'pixel-egg')).toBe(0);
      // The transcript and the command's output are inside the conversation, which starts after the row closes.
      expect(out.indexOf('The help text')).toBeGreaterThan(out.indexOf('<div class="conversation"'));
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
