import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { takeDraft } from '../web/src/draft';
import { HomePage } from '../web/src/views/Home';

/**
 * What the home page hands its suggestions and its composer. A static render cannot click, so the two are replaced
 * by stand-ins that keep their props, and the test calls the handlers the way a click or Enter would.
 */
const seen = vi.hoisted(() => ({
  pick: undefined as ((text: string) => void) | undefined,
  composer: undefined as { onSend?: (text: string, images: string[]) => Promise<void>; held?: boolean } | undefined,
}));

vi.mock('../web/src/views/Brand', async (original) => ({
  ...(await original<typeof import('../web/src/views/Brand')>()),
  Suggestions: (props: { onPick: (text: string) => void }) => {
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
  renderToStaticMarkup(
    createElement(HomePage, {
      request: (() => new Promise(() => {})) as never,
      onStart: async (...args) => {
        starts.push(args);
      },
    }),
  );
  return { starts };
}

describe('the home page', () => {
  it('fills the composer with a picked suggestion, unsent, and opens nothing', () => {
    takeDraft();
    const { starts } = home();
    seen.pick?.('find the failing test here and fix it');
    expect(takeDraft()).toEqual({ text: 'find the failing test here and fix it', images: [], send: false });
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
});
