import { createElement, type ReactNode, type RefObject } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelChoice } from '../src/interaction/models';
import { MENU_HEIGHT } from '../web/src/modelpicker';
import { ModelPicker } from '../web/src/views/ModelPicker';

/**
 * What the picker last handed Astryx's Popover and its filter box: a static render cannot press, so the test calls
 * what a press or a key would. The stand-in Popover draws its content while it is open, as the real one shows it.
 */
const seen = vi.hoisted(() => ({
  popover: undefined as
    | {
        anchorRef?: RefObject<HTMLElement | null>;
        isOpen: boolean;
        onOpenChange?: (isOpen: boolean) => void;
        placement?: string;
        role?: string;
        isModal?: boolean;
        isEnabled?: boolean;
        padding?: number;
        width?: number | string;
        label?: string;
        hasAutoFocus?: boolean;
        content: ReactNode;
      }
    | undefined,
  onKeyDown: undefined as ((e: unknown) => void) | undefined,
}));

vi.mock('@astryxdesign/core/Popover', () => ({
  Popover: (props: NonNullable<typeof seen.popover>) => {
    seen.popover = props;
    return props.isOpen ? props.content : null;
  },
}));

vi.mock('@astryxdesign/core/TextInput', () => ({
  TextInput: (props: { onKeyDown: (e: unknown) => void }) => {
    seen.onKeyDown = props.onKeyDown;
    return null;
  },
}));

const model = (id: string, lab: string): ModelChoice => ({ id, label: id, lab, location: 'local', cost: 'free' });
const MODELS = [model('local/qwen3-coder', 'qwen'), model('local/ornith', 'unknown')];

/** A trigger button where a test puts it on screen: its box, and whether it was given the focus. */
function trigger(box: { top: number; bottom: number }) {
  const focus = vi.fn();
  const ref = { current: { getBoundingClientRect: () => box, focus } as unknown as HTMLElement };
  return { ref, focus };
}

function render(o: {
  open?: boolean;
  box?: { top: number; bottom: number };
  onClose?: () => void;
  onOpen?: () => void;
  onPick?: (id: string) => void;
  current?: string;
}) {
  const t = trigger(o.box ?? { top: 900, bottom: 930 });
  const html = renderToStaticMarkup(
    createElement(ModelPicker, {
      open: o.open ?? true,
      onClose: o.onClose ?? (() => {}),
      onOpen: o.onOpen ?? (() => {}),
      anchorRef: t.ref,
      loaded: { data: { models: MODELS, defaults: {} }, reload: () => {} },
      current: o.current,
      onPick: o.onPick ?? (() => {}),
    }),
  );
  return { html, ...t };
}

/** A key pressed in the filter box, as React hands it to the handler. */
const key = (k: string) => ({
  key: k,
  keyCode: 0,
  nativeEvent: { isComposing: false },
  preventDefault: vi.fn(),
  stopPropagation: vi.fn(),
});

describe('the model menu', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('opens as a popover anchored to the button that opened it, with no dialog header', () => {
    const { html, ref } = render({});
    expect(seen.popover?.anchorRef).toBe(ref);
    expect(seen.popover?.isOpen).toBe(true);
    // The contents own their edges: the rows' highlight reaches the surface's sides.
    expect(seen.popover?.padding).toBe(0);
    // A non-modal dialog, named, holding a filter box and a list.
    expect(seen.popover?.role).toBe('dialog');
    expect(seen.popover?.isModal).toBe(false);
    expect(seen.popover?.label).toBe('Choose a model');
    // The filter box takes the focus itself, and not on a touch screen; the Popover must not override that.
    expect(seen.popover?.hasAutoFocus).toBe(false);
    expect(html).not.toContain('model-title');
    expect(html).not.toMatch(/>Model</);
  });

  it('opens and closes with its button through Popover, telling the page which', () => {
    const onOpen = vi.fn();
    const onClose = vi.fn();
    render({ open: false, onOpen, onClose });
    expect(seen.popover?.isOpen).toBe(false);
    seen.popover?.onOpenChange?.(true);
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    seen.popover?.onOpenChange?.(false);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('opens above a button at the bottom of the window, and below one near the top, sized to the room there', () => {
    vi.stubGlobal('innerHeight', 1000);
    const low = render({ box: { top: 900, bottom: 930 } });
    expect(seen.popover?.placement).toBe('above');
    expect(low.html).toMatch(new RegExp(`["; ]height:${MENU_HEIGHT}px`));
    render({ box: { top: 40, bottom: 70 } });
    expect(seen.popover?.placement).toBe('below');
    vi.stubGlobal('innerHeight', 600);
    const short = render({ box: { top: 300, bottom: 330 } });
    expect(seen.popover?.placement).toBe('above');
    expect(short.html).toMatch(/["; ]height:284px/);
  });

  it("draws each row's lab mark, and the plain circle for a lab with none", () => {
    const { html } = render({});
    expect(html).toMatch(/<svg class="lab-mark"/);
    expect(html).toContain('class="lab-mark-none"');
  });

  it('closes on Escape in the filter box and gives the focus back to its button', () => {
    const onClose = vi.fn();
    const { focus } = render({ onClose });
    const e = key('Escape');
    seen.onKeyDown?.(e);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(focus).toHaveBeenCalledTimes(1);
    // The press is the menu's: no Escape handler further out (an edit in the dock) acts on it as well.
    expect(e.preventDefault).toHaveBeenCalled();
    expect(e.stopPropagation).toHaveBeenCalled();
  });

  it('picks the highlighted row on Enter in the filter box', () => {
    const onPick = vi.fn();
    render({ onPick, current: 'local/ornith' });
    seen.onKeyDown?.(key('Enter'));
    // The highlight starts on the model in use.
    expect(onPick).toHaveBeenLastCalledWith('local/ornith');
  });
});
