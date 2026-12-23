import { Children, createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { takeDraft } from '../web/src/draft';
import { forgetModels, rememberModels } from '../web/src/modelpicker';
import { HomePage } from '../web/src/views/Home';

/**
 * What the home page hands its suggestion chips and its composer. A static render cannot click, so the two are replaced
 * by stand-ins that keep their props, and the test calls the handlers the way a click or Enter would. The briefing
 * chip needs home's folders loaded, so test/web-home-briefing.test.ts presses it on a running page.
 */
const seen = vi.hoisted(() => ({
  pick: undefined as ((text: string) => void) | undefined,
  composer: undefined as
    | { onSend?: (text: string, images: string[]) => Promise<void>; held?: boolean; footer?: ReactNode }
    | undefined,
  picker: undefined as { anchorRef?: unknown; onOpen?: () => void; open?: boolean } | undefined,
}));

vi.mock('../web/src/views/ModelPicker', async (original) => ({
  ...(await original<typeof import('../web/src/views/ModelPicker')>()),
  ModelPicker: (props: NonNullable<typeof seen.picker>) => {
    seen.picker = props;
    return null;
  },
}));

vi.mock('../web/src/views/Brand', async (original) => ({
  ...(await original<typeof import('../web/src/views/Brand')>()),
  SuggestionChips: (props: { onPick: (text: string) => void }) => {
    seen.pick = props.onPick;
    return null;
  },
}));

vi.mock('../web/src/views/Composer', () => ({
  Composer: (props: NonNullable<typeof seen.composer>) => {
    seen.composer = props;
    return null;
  },
}));

/** Renders home with a request that never answers, recording every start it asks for. */
function home() {
  const starts: unknown[] = [];
  const html = renderToStaticMarkup(
    createElement(HomePage, {
      request: (() => new Promise(() => {})) as never,
      onStart: async (...args) => {
        starts.push(args);
      },
    }),
  );
  return { starts, html };
}

describe('the home page', () => {
  it('says which mode is picked, for the accents that take its colour, and nothing for one it does not know', () => {
    const shown = (startMode: string) =>
      renderToStaticMarkup(
        createElement(HomePage, {
          request: (() => new Promise(() => {})) as never,
          onStart: async () => {},
          startMode: startMode as never,
        }),
      ).match(/<div class="home"[^>]*>/)?.[0];
    for (const mode of ['chat', 'code', 'work', 'ask']) {
      expect(shown(mode)).toBe(`<div class="home" data-mode="${mode}">`);
    }
    expect(shown('plan')).toBe('<div class="home">');
  });

  it('fills the composer with a picked suggestion, unsent, and opens nothing', () => {
    takeDraft();
    const { starts } = home();
    seen.pick?.('find the failing test here and fix it');
    expect(takeDraft()).toEqual({
      text: 'find the failing test here and fix it',
      images: [],
      send: false,
      suggested: true,
    });
    expect(starts).toEqual([]);
  });

  it('refuses a line sent before it has loaded, with a sentence, and opens nothing', async () => {
    const { starts } = home();
    await expect(seen.composer?.onSend?.('hello', [])).rejects.toThrow(
      'Quail is still loading. Send again in a moment.',
    );
    expect(starts).toEqual([]);
  });

  it('does not hold its composer until a conversation is starting', () => {
    home();
    expect(seen.composer?.held).toBe(false);
  });

  it('starts as a chat, which has no project: the footer offers Mode and no Project picker', () => {
    home();
    const footer = renderToStaticMarkup(createElement('div', null, seen.composer?.footer));
    expect(footer).toContain('Mode');
    expect(footer).toContain('Chat');
    expect(footer).not.toContain('Project');
  });

  it('draws the Model button and the Mode and Project pickers as the choices under the composer', () => {
    renderToStaticMarkup(
      createElement(HomePage, {
        request: (() => new Promise(() => {})) as never,
        onStart: async () => {},
        startMode: 'code',
      }),
    );
    const footer = renderToStaticMarkup(createElement('div', null, seen.composer?.footer));
    // The Model button is a button; each picker's class is on the box that draws it, around the button inside.
    expect(footer).toMatch(/<button[^>]*class="[^"]*\bcomposer-pick\b[^"]*"[^>]*aria-label="Model"/);
    expect(footer.match(/<div[^>]*class="astryx-selector\b[^"]*\bcomposer-pick\b/g)).toHaveLength(2);
    expect(footer).toContain('Project');
  });

  it('anchors the model menu to the Model button, which leaves opening it to the menu', () => {
    home();
    const button = (Children.toArray(seen.composer?.footer) as ReactElement[])
      .flatMap((e) => (isValidElement<{ children?: ReactNode }>(e) ? Children.toArray(e.props.children) : []))
      .find(
        (e): e is ReactElement<{ className?: string; onClick?: unknown; ref?: unknown }> =>
          isValidElement<{ className?: string }>(e) && (e.props.className ?? '').includes('home-model'),
      );
    expect(button).toBeDefined();
    expect(button?.props.ref).toBe(seen.picker?.anchorRef);
    // One press opens and one closes: the Popover toggles on the button, so the button adds no opening of its own.
    expect(button?.props.onClick).toBeUndefined();
    expect(seen.picker?.open).toBe(false);
    expect(typeof seen.picker?.onOpen).toBe('function');
  });

  it("orders the footer Mode, Project, Model: the mode picks the model's default, so it comes first", () => {
    renderToStaticMarkup(
      createElement(HomePage, {
        request: (() => new Promise(() => {})) as never,
        onStart: async () => {},
        startMode: 'code',
      }),
    );
    const footer = renderToStaticMarkup(createElement('div', null, seen.composer?.footer));
    const order = [footer.search(/>Mode<\/label>/), footer.search(/>Project<\/label>/), footer.indexOf('home-model')];
    for (const at of order) expect(at).toBeGreaterThan(-1);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('hands the Mode menu each mode with the line that says what it may do', () => {
    home();
    /** The elements in the footer's tree, without rendering any component. */
    const nodes = (node: unknown): { props: Record<string, unknown> }[] => {
      if (Array.isArray(node)) return node.flatMap(nodes);
      if (!node || typeof node !== 'object' || !('props' in node)) return [];
      const el = node as { props: Record<string, unknown> };
      return [el, ...nodes(el.props.children)];
    };
    const mode = nodes(seen.composer?.footer).find((n) => n.props.label === 'Mode');
    const options = mode?.props.options as { label: string; description?: string }[];
    expect(options.map((o) => o.label)).toEqual(['Chat', 'Code', 'Work', 'Ask']);
    for (const option of options) expect(option.description, option.label).toMatch(/^[A-Z].+\.$/);
  });

  it("names the mode's model on the Model button by its short name, with its full id in the tooltip", () => {
    const id = 'smoke/Ornith-1.5-35B-A3B';
    rememberModels({
      models: [{ id, label: id, lab: 'unknown', location: 'local', cost: 'free' }],
      defaults: { chat: id },
    });
    try {
      home();
      const footer = renderToStaticMarkup(createElement('div', null, seen.composer?.footer));
      expect(footer).toContain('aria-label="Model: Ornith 1.5 35B-A3B"');
      expect(footer).toMatch(/<span class="home-model-name">Ornith 1\.5 35B-A3B<\/span>/);
      expect(footer).toContain(`${id} · Change the model (/model)`);
    } finally {
      forgetModels();
    }
  });

  it('names no model on the Model button until the list has loaded', () => {
    home();
    const footer = renderToStaticMarkup(createElement('div', null, seen.composer?.footer));
    expect(footer).toContain('home-model');
    expect(footer).toMatch(/home-model[^>]*>.*Model/);
  });

  it('keeps the large quail over the greeting, with no egg in the top right corner: the column is all there is', () => {
    const { html } = home();
    // In a conversation the egg sits beside the context meter and Share; on home it was alone in an empty corner.
    expect(html).toMatch(/^<div class="home-stage"><canvas[^>]*><\/canvas><div class="home" data-mode="chat">/);
    expect(html).not.toContain('pixel-egg');
    expect(html).not.toContain('chat-corner');
    expect(html).toMatch(/<svg class="pixel-art pixel-quail quail-lg"/);
    expect(html.indexOf('pixel-quail')).toBeLessThan(html.indexOf('home-greeting'));
    expect(html).not.toContain('bird-and-egg');
  });
});
