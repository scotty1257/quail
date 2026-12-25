import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Connection } from '../web/src/connection';
import { type Conversations, emptyConversation } from '../web/src/store';
import { Conversation } from '../web/src/views/Conversation';

/**
 * The conversation page hands the revisions hook's pieces to the composer and the dock. The composer is a stand-in
 * that keeps its props, and the hook a stand-in whose pieces the test can recognise.
 */
const seen = vi.hoisted(() => ({ composer: {} as Record<string, unknown>, revisions: {} as Record<string, unknown> }));
const hook = vi.hoisted(() => ({ onDockKeyDown: () => {}, editing: 'u1' as string | undefined }));
vi.mock('../web/src/views/Composer', () => ({
  Composer: (props: Record<string, unknown>) => {
    seen.composer = props;
    return null;
  },
}));
vi.mock('../web/src/views/Revise', () => ({
  useRevisions: (args: Record<string, unknown>) => {
    seen.revisions = args;
    return {
      actionsFor: () => [],
      onDockKeyDown: hook.onDockKeyDown,
      bar: null,
      editing: hook.editing,
    };
  },
}));

const connection = {
  onEvent: () => () => {},
  request: () => new Promise(() => {}),
  engineVersion: '0.4.0',
} as unknown as Connection;

describe('the conversation page and its revisions', () => {
  it('shares one composer between the box and Edit, which fills it and sends in its place', () => {
    const state = emptyConversation();
    const conversations = { subscribe: () => () => {}, get: () => state, resets: () => 0 } as unknown as Conversations;
    renderToStaticMarkup(createElement(Conversation, { connection, conversations, sessionId: 's' }));
    expect(seen.composer.controller).toBeDefined();
    expect(seen.revisions.composer).toBe(seen.composer.controller);
    expect(seen.composer.onSend).toBeUndefined();
  });

  it.each([
    ['is the edit’s while it is open', 'u1'],
    ['is Stop’s once the edit is on its way', undefined],
  ])('Escape %s', (_whose, editing) => {
    hook.editing = editing;
    onTestFinished(() => {
      hook.editing = 'u1';
    });
    const state = emptyConversation();
    const conversations = { subscribe: () => () => {}, get: () => state, resets: () => 0 } as unknown as Conversations;
    renderToStaticMarkup(createElement(Conversation, { connection, conversations, sessionId: 's' }));
    expect(seen.composer.escapeTaken).toBe(editing !== undefined);
  });

  it('marks the message being edited in the transcript', () => {
    const empty = emptyConversation();
    const state = {
      ...empty,
      transcript: {
        ...empty.transcript,
        blocks: [{ id: 'u1', kind: 'user', turnId: 't1', text: 'Fix the parser', turn: 1 }],
      },
    } as typeof empty;
    const conversations = { subscribe: () => () => {}, get: () => state, resets: () => 0 } as unknown as Conversations;
    const html = renderToStaticMarkup(createElement(Conversation, { connection, conversations, sessionId: 's' }));
    expect(html).toMatch(/<li[^>]*data-message="u1"[^>]*data-editing=""/);
  });
});
