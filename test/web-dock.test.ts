import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Connection } from '../web/src/connection';
import { setDraft, subscribeDraft, takeDraft } from '../web/src/draft';
import { Composer } from '../web/src/views/Composer';

const connection = { request: () => new Promise(() => {}) } as unknown as Connection;

const composer = (props: { busy?: boolean; waiting?: boolean } = {}) =>
  renderToStaticMarkup(
    createElement(Composer, { connection, sessionId: 's', busy: false, queue: [], onError: () => {}, ...props }),
  );

describe('the draft store', () => {
  it('hands a draft over once', () => {
    takeDraft();
    setDraft('hello');
    expect(takeDraft()).toBe('hello');
    expect(takeDraft()).toBeUndefined();
  });

  it('tells subscribers until they unsubscribe', () => {
    let told = 0;
    const stop = subscribeDraft(() => told++);
    setDraft('a');
    expect(told).toBe(1);
    stop();
    setDraft('b');
    expect(told).toBe(1);
    takeDraft();
  });
});

describe('the composer markup', () => {
  it('is a prompt glyph, a labelled box and a hints line, with no inline style', () => {
    const html = composer();
    expect(html).toContain('<span class="prompt-glyph" aria-hidden="true">›</span>');
    expect(html).toContain('<p class="composer-hints" aria-hidden="true">');
    expect(html).toContain('aria-label="Message"');
    expect(html).toContain('placeholder="Message quail, / for commands, @ for files"');
    expect(html).not.toContain('style=');
  });

  it('marks a busy composer and one that waits on an approval', () => {
    expect(composer()).toContain('class="composer"');
    expect(composer({ busy: true })).toContain('class="composer working"');
    expect(composer({ busy: true, waiting: true })).toContain('class="composer working waiting"');
  });
});
