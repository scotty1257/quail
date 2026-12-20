import { describe, expect, it } from 'vitest';
import { GLOBAL_SHORTCUTS, registerShortcuts, shortcutRefusedNote } from '../electron/shortcuts';

describe('GLOBAL_SHORTCUTS', () => {
  it('brings Quail forward to its message box, and to dictation', () => {
    expect(GLOBAL_SHORTCUTS).toEqual([
      { accelerator: 'Control+Option+Space', command: 'focusComposer' },
      { accelerator: 'Control+Option+D', command: 'toggleDictation' },
    ]);
  });
});

describe('registerShortcuts', () => {
  const at = new Date('2026-12-20T10:00:00.000Z');

  it('registers each shortcut to run its command, and notes nothing when every one is free', () => {
    const handlers = new Map<string, () => void>();
    const ran: string[] = [];
    const notes = registerShortcuts(
      (accelerator, fn) => {
        handlers.set(accelerator, fn);
        return true;
      },
      (command) => ran.push(command),
      at,
    );
    expect(notes).toEqual([]);
    handlers.get('Control+Option+D')?.();
    handlers.get('Control+Option+Space')?.();
    expect(ran).toEqual(['toggleDictation', 'focusComposer']);
  });

  it('skips a shortcut another app holds with one note for engine.log, and still registers the rest', () => {
    const registered: string[] = [];
    const notes = registerShortcuts(
      (accelerator) => {
        if (accelerator === 'Control+Option+Space') return false;
        registered.push(accelerator);
        return true;
      },
      () => {},
      at,
    );
    expect(registered).toEqual(['Control+Option+D']);
    expect(notes).toEqual([shortcutRefusedNote('Control+Option+Space', at)]);
  });

  it('treats a register that throws as refused, so a bad shortcut never stops the app', () => {
    const notes = registerShortcuts(
      () => {
        throw new Error('invalid accelerator');
      },
      () => {},
      at,
    );
    expect(notes).toHaveLength(2);
  });
});

describe('shortcutRefusedNote', () => {
  it('is one timestamped line naming the shortcut and what to do', () => {
    const note = shortcutRefusedNote('Control+Option+D', new Date('2026-12-20T10:00:00.000Z'));
    expect(note).toBe(
      '--- 2026-12-20T10:00:00.000Z The shortcut Control+Option+D is taken by another app, so Quail skipped it. ' +
        'Free it in that app or in System Settings ▸ Keyboard ▸ Keyboard Shortcuts, then open Quail again.\n',
    );
    expect(note.trimEnd()).not.toContain('\n');
  });
});
