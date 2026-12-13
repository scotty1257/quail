import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ModelPicker } from '../web/src/views/ModelPicker';

/** What the picker last handed Astryx's Dialog: a static render cannot press, so the test calls what a press would. */
const seen = vi.hoisted(() => ({
  dialog: undefined as { purpose?: string; isOpen: boolean; onOpenChange?: (isOpen: boolean) => void } | undefined,
}));

vi.mock('@astryxdesign/core/Dialog', () => ({
  Dialog: (props: NonNullable<typeof seen.dialog>) => {
    seen.dialog = props;
    return null;
  },
  DialogHeader: () => null,
}));

const astryx = (file: string) =>
  readFileSync(join(__dirname, '..', 'node_modules', '@astryxdesign', 'core', 'src', file), 'utf8');

describe('closing the model picker', () => {
  it('asks for the dialog a press outside closes, and closes when the dialog says it was dismissed', () => {
    const onClose = vi.fn();
    renderToStaticMarkup(
      createElement(ModelPicker, { open: true, onClose, loaded: { reload: () => {} }, onPick: () => {} }),
    );
    expect(seen.dialog?.isOpen).toBe(true);
    // Astryx's `form` and `required` dialogs ignore a press on the backdrop; only `info` closes on one.
    expect(seen.dialog?.purpose).toBe('info');
    seen.dialog?.onOpenChange?.(true);
    expect(onClose).not.toHaveBeenCalled();
    seen.dialog?.onOpenChange?.(false);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("relies on Astryx's own rule: an info dialog closes on a press that starts and ends on the backdrop", () => {
    const dialog = astryx('Dialog/Dialog.tsx');
    expect(dialog).toContain("const allowBackdropClick = purpose === 'info';");
    expect(dialog).toMatch(/useBackdropPress\(\s*handleBackdropPress,\s*allowBackdropClick,/);
    // A drag that starts inside the dialog and ends outside sends its click to the dialog too; it must not close it.
    const press = astryx('Layer/useBackdropPress.ts');
    expect(press).toContain('const isOnBackdrop = event.target === event.currentTarget;');
    expect(press).toContain('startedOnBackdropRef.current && event.target === event.currentTarget;');
    expect(press).toMatch(/isEnabled &&\s*pressWasOnBackdrop &&/);
  });
});
