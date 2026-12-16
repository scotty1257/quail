import { createElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelChoice } from '../src/interaction/models';
import type { EventFrame } from '../web/src/connection';
import { forgetModels, type PickerRow, rememberModels } from '../web/src/modelpicker';
import { applyFrame, emptyConversation } from '../web/src/store';
import { SessionModelPicker } from '../web/src/views/ModelPicker';

/**
 * A static render cannot click, so the popover is replaced by a stand-in that shows its contents, and each row by one
 * that keeps its props: the test presses a row by calling its onClick, as a click or Enter would.
 */
const seen = vi.hoisted(() => ({
  rows: [] as { label: ReactElement<{ row: PickerRow }>; onClick?: () => void }[],
  popover: undefined as { isOpen: boolean; isEnabled?: boolean; anchorRef?: unknown } | undefined,
}));

vi.mock('@astryxdesign/core/Popover', () => ({
  Popover: (props: { isOpen: boolean; isEnabled?: boolean; anchorRef?: unknown; content: ReactNode }) => {
    seen.popover = props;
    return props.isOpen ? props.content : null;
  },
}));

vi.mock('@astryxdesign/core/List', () => ({
  List: (props: { children: ReactNode }) => props.children,
  ListItem: (props: (typeof seen.rows)[number]) => {
    seen.rows.push(props);
    return null;
  },
}));

const model = (id: string, location: ModelChoice['location']): ModelChoice => ({
  id,
  label: id,
  lab: 'qwen',
  location,
  cost: 'free',
});
const LOCAL = model('local/ornith', 'local');
const HOSTED = model('openrouter/qwen/qwen3-coder', 'remote');

/** Renders the open picker over a remembered list, with a connection that records what it is asked. */
function picker(current: string, over: { blocked?: boolean } = {}) {
  const sent: [string, unknown][] = [];
  const closed = vi.fn();
  const opened = vi.fn();
  const anchorRef = { current: null };
  seen.rows = [];
  rememberModels({ models: [LOCAL, HOSTED], defaults: {} });
  renderToStaticMarkup(
    createElement(SessionModelPicker, {
      connection: {
        request: (async (method: string, params: unknown) => {
          sent.push([method, params]);
          return {};
        }) as never,
      },
      sessionId: 's1',
      current,
      open: true,
      blocked: over.blocked ?? false,
      onClose: closed,
      onOpen: opened,
      anchorRef,
      onError: () => {},
    }),
  );
  // Each row's label is its name with its tags, drawn from the picker's row.
  const rows = () => seen.rows.map((r) => ({ ...r.label.props.row, press: r.onClick }));
  const press = (id: string) =>
    rows()
      .find((r) => r.id === id)
      ?.press?.();
  const marked = () =>
    rows()
      .filter((r) => r.current)
      .map((r) => r.id);
  return { sent, closed, opened, anchorRef, press, marked, rows };
}

describe("a conversation's model picker", () => {
  afterEach(() => forgetModels());

  it('shows the remembered list at once, and a picked row runs /model <id> in the conversation', () => {
    const { sent, closed, press, rows } = picker(LOCAL.id);
    expect(rows().map((r) => r.id)).toEqual([LOCAL.id, HOSTED.id]);
    press(HOSTED.id);
    expect(sent).toEqual([['command.invoke', { sessionId: 's1', line: '/model openrouter/qwen/qwen3-coder' }]]);
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('sends nothing when the picked row is the model the conversation is on', () => {
    const { sent, closed, press } = picker(LOCAL.id);
    press(LOCAL.id);
    expect(sent).toEqual([]);
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('moves its mark when the engine says the status changed, and the old model can be picked back', () => {
    const before = emptyConversation({ mode: 'chat', model: LOCAL.id });
    expect(picker(before.status.model).marked()).toEqual([LOCAL.id]);
    const frame = {
      kind: 'event',
      sessionId: 's1',
      seq: 1,
      controller: {
        kind: 'status.changed',
        mode: 'chat',
        auto: false,
        planMode: false,
        model: HOSTED.id,
        think: false,
      },
    } as EventFrame;
    const after = applyFrame(before, frame, 0);
    const { sent, press, marked } = picker(after.status.model);
    expect(marked()).toEqual([HOSTED.id]);
    press(LOCAL.id);
    expect(sent).toEqual([['command.invoke', { sessionId: 's1', line: '/model local/ornith' }]]);
  });

  it("anchors to the status line's model button, and opens from it", () => {
    const { anchorRef } = picker(LOCAL.id);
    expect(seen.popover?.anchorRef).toBe(anchorRef);
    expect(seen.popover?.isEnabled).not.toBe(false);
  });

  it("stays shut while a command's question is showing, and its button opens nothing", () => {
    picker(LOCAL.id, { blocked: true });
    expect(seen.rows).toEqual([]);
    expect(seen.popover?.isOpen).toBe(false);
    // The engine's question comes first: a press on the model button must not open the menu over it.
    expect(seen.popover?.isEnabled).toBe(false);
  });
});
