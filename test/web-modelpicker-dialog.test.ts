import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ModelPicker } from '../web/src/views/ModelPicker';

/** What the picker last handed Astryx's Dialog: a static render cannot press, so the test calls what a press would. */
const seen = vi.hoisted(() => ({
  dialog: undefined as
    | {
        purpose?: string;
        maxHeight?: string;
        className?: string;
        isOpen: boolean;
        onOpenChange?: (isOpen: boolean) => void;
      }
    | undefined,
}));

vi.mock('@astryxdesign/core/Dialog', () => ({
  Dialog: (props: NonNullable<typeof seen.dialog>) => {
    seen.dialog = props;
    return null;
  },
  DialogHeader: () => null,
}));

describe('closing the model picker', () => {
  it('asks for the dialog a press outside closes, and closes when the dialog says it was dismissed', () => {
    const onClose = vi.fn();
    renderToStaticMarkup(
      createElement(ModelPicker, { open: true, onClose, loaded: { reload: () => {} }, onPick: () => {} }),
    );
    expect(seen.dialog?.isOpen).toBe(true);
    // Astryx's `form` and `required` dialogs ignore a press on the backdrop; only `info`, its default, closes on one.
    expect(seen.dialog?.purpose).toBe('info');
    seen.dialog?.onOpenChange?.(true);
    expect(onClose).not.toHaveBeenCalled();
    seen.dialog?.onOpenChange?.(false);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('marks the dialog as the picker, and as shutting once it is closed, which keeps it shown for the shut', () => {
    const render = (open: boolean) =>
      renderToStaticMarkup(
        createElement(ModelPicker, { open, onClose: () => {}, loaded: { reload: () => {} }, onPick: () => {} }),
      );
    render(true);
    expect(seen.dialog?.className).toBe('model-dialog');
    render(false);
    expect(seen.dialog?.isOpen).toBe(false);
    expect(seen.dialog?.className).toBe('model-dialog model-dialog-shut');
  });

  it('may use nearly all of a short window, where three quarters of it would leave the list a row or two', () => {
    renderToStaticMarkup(
      createElement(ModelPicker, { open: true, onClose: () => {}, loaded: { reload: () => {} }, onPick: () => {} }),
    );
    // Never less than Astryx's own cap (three quarters of the window), and in a short window the window less a
    // margin, up to the height where the picker's eleven rows fit anyway.
    expect(seen.dialog?.maxHeight).toBe('max(75dvh, min(100dvh - var(--spacing-8), calc(var(--spacing-8) * 17)))');
  });
});
