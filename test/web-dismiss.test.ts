import { describe, expect, it } from 'vitest';
import { watchDismiss } from '../web/src/dismiss';
import { cancelsOnOutsidePress } from '../web/src/views/PromptDialog';

/** A stand-in for the window, and for the nodes of a page: `card` and what is in it are inside, the rest outside. */
function page(presses = true) {
  const target = new EventTarget();
  const card = { name: 'card' } as unknown as EventTarget;
  const item = { name: 'item in the card' } as unknown as EventTarget;
  const transcript = { name: 'transcript' } as unknown as EventTarget;
  const composer = { name: 'composer' } as unknown as EventTarget;
  const statusLine = { name: 'status line' } as unknown as EventTarget;
  let dismissed = 0;
  const stop = watchDismiss({
    target,
    inside: (node) => node === card || node === item,
    presses,
    onDismiss: () => {
      dismissed += 1;
    },
  });
  const send = (type: string, on: EventTarget | null, init: Record<string, unknown> = {}) => {
    const event = new Event(type, { cancelable: true });
    Object.defineProperty(event, 'target', { value: on });
    Object.assign(event, { button: 0, ...init });
    target.dispatchEvent(event);
    return event;
  };
  const press = (down: EventTarget, up: EventTarget = down, init: Record<string, unknown> = {}) => {
    send('pointerdown', down, init);
    send('pointerup', up, init);
  };
  const key = (name: string, init: Record<string, unknown> = {}) => send('keydown', transcript, { key: name, ...init });
  return { target, card, item, transcript, composer, statusLine, stop, send, press, key, dismissed: () => dismissed };
}

describe('a press outside a waiting question', () => {
  it('cancels it: on the transcript, the composer or the status line', () => {
    for (const where of ['transcript', 'composer', 'statusLine'] as const) {
      const p = page();
      p.press(p[where]);
      expect(p.dismissed(), where).toBe(1);
    }
  });

  it('does nothing inside the card', () => {
    const p = page();
    p.press(p.card);
    p.press(p.item);
    expect(p.dismissed()).toBe(0);
  });

  it('does not cancel when a drag starts inside the card and ends outside it, or the other way round', () => {
    const p = page();
    p.press(p.item, p.transcript);
    p.press(p.transcript, p.card);
    expect(p.dismissed()).toBe(0);
    // The drag left nothing behind: the next whole press outside still cancels.
    p.press(p.transcript);
    expect(p.dismissed()).toBe(1);
  });

  it('does not cancel on a release whose press came before the question, or on a touch the page took as a scroll', () => {
    const p = page();
    p.send('pointerup', p.transcript);
    expect(p.dismissed()).toBe(0);
    p.send('pointerdown', p.transcript);
    p.send('pointercancel', p.transcript);
    p.send('pointerup', p.transcript);
    expect(p.dismissed()).toBe(0);
  });

  it('ignores the other mouse buttons, which open a menu and are not a press on the page', () => {
    const p = page();
    p.press(p.transcript, p.transcript, { button: 2 });
    p.press(p.transcript, p.transcript, { button: 1 });
    expect(p.dismissed()).toBe(0);
  });

  it('is not watched for a question that must be answered in its card, while Escape still is', () => {
    const p = page(false);
    p.press(p.transcript);
    expect(p.dismissed()).toBe(0);
    p.key('Escape');
    expect(p.dismissed()).toBe(1);
  });

  it('stops watching when the question goes', () => {
    const p = page();
    p.stop();
    p.press(p.transcript);
    p.key('Escape');
    expect(p.dismissed()).toBe(0);
  });
});

describe('Escape while a question waits', () => {
  it('cancels it wherever the focus is, in the card or outside it', () => {
    const p = page();
    p.send('keydown', p.composer, { key: 'Escape' });
    p.send('keydown', p.item, { key: 'Escape' });
    p.send('keydown', null, { key: 'Escape' });
    expect(p.dismissed()).toBe(3);
  });

  it('leaves the other keys alone', () => {
    const p = page();
    p.key('Enter');
    p.key('a');
    expect(p.dismissed()).toBe(0);
  });

  it('stands down when something else took the press: an open menu, a dialog, the composer closing its own menu', () => {
    const p = page();
    const event = new Event('keydown', { cancelable: true });
    Object.assign(event, { key: 'Escape' });
    // A listener nearer the key (Astryx's layer stack, the composer) handles it and says so.
    event.preventDefault();
    p.target.dispatchEvent(event);
    expect(p.dismissed()).toBe(0);
  });

  it('cancels one question at most while it is held: the next one needs a press of its own', () => {
    const p = page();
    p.key('Escape');
    p.key('Escape', { repeat: true });
    expect(p.dismissed()).toBe(1);
  });

  it('leaves an Escape that ends an input method composition to the input method', () => {
    const p = page();
    p.key('Escape', { isComposing: true });
    p.key('Escape', { keyCode: 229 });
    expect(p.dismissed()).toBe(0);
  });
});

describe('which questions a press outside cancels', () => {
  const prompt = (type: 'pick' | 'confirm') =>
    ({ kind: 'prompt.requested', promptId: 'p', type, title: 'Model', items: [] }) as never;

  it('a list to pick from, such as /model: leaving it is the same as its Cancel', () => {
    expect(cancelsOnOutsidePress(prompt('pick'))).toBe(true);
  });

  it('not a confirmation before files are overwritten: it waits for one of its own answers, or Escape', () => {
    expect(cancelsOnOutsidePress(prompt('confirm'))).toBe(false);
  });
});
