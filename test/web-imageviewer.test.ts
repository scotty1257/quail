import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { HIGHLIGHT_INKS, REDACT_COLOR, STROKE_WIDTHS, TEXT_INKS, TEXT_SIZES } from '../web/src/annotate';
import { SAVE_FAILED, TOO_SMALL_TO_BLACK_OUT, WIDER_BLACK_OUTS } from '../web/src/imageedit';
import { AnnotateTools, stageKey, TOOLS, ToolOptions, ZoomControls } from '../web/src/views/ImageTools';
import { ImageViewer, ViewerMessage, ViewerPanel } from '../web/src/views/ImageViewer';

/** What the viewer last handed Astryx's Dialog: a static render cannot press, so the test calls what a press would. */
const seen = vi.hoisted(() => ({
  dialog: undefined as
    | { purpose?: string; isOpen: boolean; onOpenChange?: (isOpen: boolean) => void; 'aria-label'?: string }
    | undefined,
}));

vi.mock('@astryxdesign/core/Dialog', () => ({
  Dialog: (props: NonNullable<typeof seen.dialog>) => {
    seen.dialog = props;
    return null;
  },
  DialogHeader: () => null,
}));

const IMAGE = { name: 'shot.png', mime: 'image/png', data: 'iVBORw0KGgo=' };
const noop = () => {};
const html = (element: ReturnType<typeof createElement>) => renderToStaticMarkup(element);
/** Every button in the markup, as its opening tag. */
const buttons = (markup: string) => markup.match(/<button\b[^>]*>/g) ?? [];
const named = (markup: string, name: string) => buttons(markup).find((b) => b.includes(`aria-label="${name}"`)) ?? '';
const pressed = (markup: string) =>
  buttons(markup)
    .filter((b) => b.includes('aria-pressed="true"'))
    .map((b) => /aria-label="([^"]+)"/.exec(b)?.[1]);

describe("the viewer's tools", () => {
  const tools = (over: Partial<Parameters<typeof AnnotateTools>[0]> = {}) =>
    html(
      createElement(AnnotateTools, {
        tool: 'move',
        onTool: noop,
        canUndo: false,
        canRedo: false,
        canReset: false,
        onUndo: noop,
        onRedo: noop,
        onReset: noop,
        ...over,
      }),
    );

  it('are one toolbar, named, that the arrow keys move through', () => {
    const out = tools();
    expect(out.match(/role="toolbar"/g)).toHaveLength(1);
    expect(out).toMatch(/role="toolbar" aria-label="Annotate" aria-orientation="horizontal"/);
  });

  it('offer Move, Highlight, Text, Black out and Crop, each a named toggle with its own icon', () => {
    expect(TOOLS.map((t) => t.name)).toEqual(['Move', 'Highlight', 'Text', 'Black out', 'Crop']);
    const out = tools();
    for (const t of TOOLS) {
      expect(named(out, t.name), t.name).toMatch(/aria-pressed="(true|false)"/);
    }
    for (const icon of ['lucide-hand', 'lucide-highlighter', 'lucide-type', 'lucide-crop']) {
      expect(out).toContain(icon);
    }
  });

  it('draw Black out as lines of text with a bar across one, in the black the tool paints, in either theme', () => {
    const button = tools().match(/<button\b[^>]*aria-label="Black out"[\s\S]*?<\/button>/)?.[0] ?? '';
    // Two lines of text in the text colour, and a bar across the line between them.
    expect(button).toMatch(/<path d="M4 4h16M4 20h10"/);
    // currentColor would make it a white bar in the dark theme: the opposite of what the tool does.
    expect(button).toMatch(new RegExp(`<rect [^>]*fill="${REDACT_COLOR}"`));
    expect(button).toContain('stroke="currentColor"');
    expect(button).not.toContain('fill="currentColor"');
  });

  it('press exactly the chosen tool', () => {
    expect(pressed(tools())).toEqual(['Move']);
    expect(pressed(tools({ tool: 'redact' }))).toEqual(['Black out']);
    expect(pressed(tools({ tool: 'highlight' }))).toEqual(['Highlight']);
  });

  it('name Undo, Redo and Reset, and switch each off while it has nothing to do', () => {
    const idle = tools();
    for (const name of ['Undo', 'Redo', 'Reset']) {
      expect(named(idle, name), name).toMatch(/aria-disabled="true"|\bdisabled=""/);
    }
    const busy = tools({ canUndo: true, canRedo: true, canReset: true });
    for (const name of ['Undo', 'Redo', 'Reset']) {
      expect(named(busy, name), name).not.toBe('');
      expect(named(busy, name), name).not.toMatch(/aria-disabled="true"|\bdisabled=""/);
    }
  });
});

describe("a tool's options", () => {
  const options = (over: Partial<Parameters<typeof ToolOptions>[0]> = {}) =>
    html(
      createElement(ToolOptions, {
        tool: 'highlight',
        ink: HIGHLIGHT_INKS[0].color,
        level: 1,
        onInk: noop,
        onLevel: noop,
        cropping: false,
        onApplyCrop: noop,
        onCancelCrop: noop,
        ...over,
      }),
    );

  it('give the highlighter a few colours and three widths, as named toggles in a toolbar', () => {
    const out = options();
    expect(out).toMatch(/role="toolbar" aria-label="Highlight options"/);
    expect(HIGHLIGHT_INKS.length).toBeGreaterThanOrEqual(3);
    for (const ink of HIGHLIGHT_INKS) expect(named(out, ink.name), ink.name).toMatch(/aria-pressed/);
    for (const width of STROKE_WIDTHS) expect(named(out, width.name), width.name).toMatch(/aria-pressed/);
    expect(pressed(out)).toEqual([HIGHLIGHT_INKS[0].name, STROKE_WIDTHS[1].name]);
  });

  it('show each colour as a square, a pixel of ink, not a round dot', () => {
    const out = options();
    expect(out.match(/<svg class="viewer-swatch"[^>]*><rect /g)).toHaveLength(HIGHLIGHT_INKS.length);
    expect(out).not.toContain('<circle');
  });

  it('give text its colours and two sizes', () => {
    const out = options({ tool: 'text', ink: TEXT_INKS[2].color, level: 0 });
    expect(out).toMatch(/role="toolbar" aria-label="Text options"/);
    expect(TEXT_SIZES).toHaveLength(2);
    expect(pressed(out)).toEqual([TEXT_INKS[2].name, TEXT_SIZES[0].name]);
  });

  it('give a crop Apply and Cancel while an area is chosen, and only then', () => {
    const out = options({ tool: 'crop', cropping: true });
    expect(out).toMatch(/role="toolbar" aria-label="Crop options"/);
    expect(out).toMatch(/<button\b[^>]*>.*Apply.*<\/button>/);
    expect(out).toMatch(/<button\b[^>]*>.*Cancel crop.*<\/button>/);
    expect(options({ tool: 'crop', cropping: false })).not.toContain('<button');
  });

  it('say in a line what each tool does, with no buttons where a tool has no choices', () => {
    for (const t of TOOLS) {
      const out = options({ tool: t.id });
      expect(out, t.name).toContain(t.hint);
      expect(t.hint.length, t.name).toBeGreaterThan(10);
    }
    expect(options({ tool: 'move' })).not.toContain('<button');
    expect(options({ tool: 'redact' })).not.toContain('<button');
  });

  it('tell a phone to pinch to zoom, with no keys or wheel it does not have', () => {
    const out = options({ tool: 'move', coarse: true });
    expect(out).toContain('Drag to move the image when it is zoomed in. Pinch to zoom.');
    expect(out).not.toMatch(/Ctrl|⌘|scroll/);
    // A mouse or trackpad keeps the keys and the wheel.
    expect(options({ tool: 'move' })).toContain('hold Ctrl or ⌘ and scroll');
    // The other tools say the same on both.
    for (const t of TOOLS.filter((t) => t.id !== 'move'))
      expect(options({ tool: t.id, coarse: true })).toContain(t.hint);
  });

  it('say in the same line that an area was too small to black out, and how to cover a small one', () => {
    const out = options({ tool: 'redact', notice: TOO_SMALL_TO_BLACK_OUT });
    expect(out).toContain(TOO_SMALL_TO_BLACK_OUT);
    expect(out).not.toContain(TOOLS.find((t) => t.id === 'redact')?.hint);
    expect(TOO_SMALL_TO_BLACK_OUT).toMatch(/too small.*zoom in/i);
  });
});

describe('the zoom controls', () => {
  const zoom = (over: Partial<Parameters<typeof ZoomControls>[0]> = {}) =>
    html(
      createElement(ZoomControls, {
        label: '63%',
        fitted: true,
        canZoomIn: true,
        canZoomOut: false,
        canToggle: true,
        onZoomIn: noop,
        onZoomOut: noop,
        onToggle: noop,
        ...over,
      }),
    );

  it('are a named group: zoom out, the zoom, zoom in, and one button between fit and actual size', () => {
    const out = zoom();
    expect(out).toMatch(/role="group" aria-label="Zoom"/);
    expect(named(out, 'Zoom out')).toMatch(/aria-disabled="true"|\bdisabled=""/);
    expect(named(out, 'Zoom in')).not.toMatch(/aria-disabled="true"|\bdisabled=""/);
    expect(out).toContain('63%');
    expect(out.indexOf('aria-label="Zoom out"')).toBeLessThan(out.indexOf('63%'));
    expect(out.indexOf('63%')).toBeLessThan(out.indexOf('aria-label="Zoom in"'));
  });

  it('offers actual size while the image is fitted, and the fit otherwise', () => {
    expect(named(zoom({ fitted: true }), 'Show at actual size')).not.toBe('');
    expect(named(zoom({ fitted: true }), 'Fit to window')).toBe('');
    expect(named(zoom({ fitted: false }), 'Fit to window')).not.toBe('');
  });

  it('words the switch, so it is not a second percentage beside the zoom', () => {
    expect(zoom({ fitted: true })).toContain('Actual size');
    expect(zoom({ fitted: true })).not.toContain('100%');
    expect(zoom({ fitted: false })).toMatch(/>Fit</);
  });
});

describe('the viewer', () => {
  const panel = (over: Partial<Parameters<typeof ViewerPanel>[0]> = {}) =>
    html(createElement(ViewerPanel, { image: IMAGE, onClose: noop, ...over }));

  it('draws the image on a canvas that has a name, takes the keyboard and says what the keys do', () => {
    const canvas = panel().match(/<canvas\b[^>]*>/)?.[0] ?? '';
    expect(canvas).toContain('class="viewer-canvas"');
    expect(canvas).toContain('role="img"');
    expect(canvas).toContain('aria-label="shot.png"');
    expect(canvas).toContain('tabindex="0"');
    expect(canvas).toMatch(/aria-describedby="[^"]+"/);
  });

  it('only views a sent image: zoom, and no tools, Done or Cancel', () => {
    const out = panel();
    expect(out).toMatch(/role="group" aria-label="Zoom"/);
    expect(out).not.toContain('role="toolbar"');
    expect(out).not.toMatch(/<button\b[^>]*>.*Done.*<\/button>/);
  });

  it('adds the tools, Done and Cancel for an image still in the composer', () => {
    const out = panel({ onSave: noop });
    expect(out).toMatch(/role="toolbar" aria-label="Annotate"/);
    expect(out).toMatch(/<button\b[^>]*>.*Cancel.*<\/button>/);
    expect(out).toMatch(/<button\b[^>]*>.*Done.*<\/button>/);
    expect(pressed(out)).toEqual(['Move']);
  });

  it('has one polite live region for what just happened', () => {
    const out = panel({ onSave: noop });
    expect(out.match(/<p class="sr-only" role="status" aria-live="polite">/g)).toHaveLength(1);
  });

  it('says it is opening the image in its own live region, and keeps the spinner silent so nothing stale is left', () => {
    const out = panel({ onSave: noop });
    expect(out).toContain('<p class="sr-only" role="status" aria-live="polite">Opening the image…</p>');
    // Astryx's spinner announces through a page-wide region that keeps its last words after the image has opened.
    expect(out).toMatch(/<div aria-hidden="true" class="astryx-spinner[^"]*"[^>]*><span role="progressbar"/);
  });

  it('draws the image smooth at the fit, and square-pixelled only past 100%', () => {
    expect(panel().match(/<canvas\b[^>]*>/)?.[0]).not.toContain('data-magnified');
  });

  it('opens in a dialog a press outside closes, named after the file, and closes when the dialog is dismissed', () => {
    const onClose = vi.fn();
    html(createElement(ImageViewer, { image: IMAGE, onClose }));
    expect(seen.dialog?.isOpen).toBe(true);
    expect(seen.dialog?.purpose).toBe('info');
    seen.dialog?.onOpenChange?.(true);
    expect(onClose).not.toHaveBeenCalled();
    seen.dialog?.onOpenChange?.(false);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('is closed, with nothing drawn, while there is no image', () => {
    html(createElement(ImageViewer, { image: undefined, onClose: noop }));
    expect(seen.dialog?.isOpen).toBe(false);
  });
});

describe('what a Done that sent nothing says under the image', () => {
  const line = (said: Parameters<typeof ViewerMessage>[0]['said']) => html(createElement(ViewerMessage, { said }));
  /** Every declaration given to the class, in the rules that name it alone or with others. */
  const rule = (name: string) =>
    [...readFileSync('web/src/app.css', 'utf8').matchAll(new RegExp(`\\.${name}\\s*\\{([^}]*)\\}`, 'g'))]
      .map((m) => m[1])
      .join('');

  it('shows the wider black-outs as a notice in the body colour, not as an error', () => {
    const out = line({ tone: 'notice', text: WIDER_BLACK_OUTS });
    expect(out).toBe(`<p class="viewer-notice">${WIDER_BLACK_OUTS}</p>`);
    expect(out).not.toContain('role="alert"');
    expect(out).not.toContain('viewer-error');
    expect(rule('viewer-notice')).toContain('color: var(--color-text-primary)');
    expect(rule('viewer-notice')).not.toContain('error');
    // Wrapped so a phone's narrow line does not end on one word.
    expect(rule('viewer-notice')).toContain('text-wrap: pretty');
  });

  it('keeps a refusal or a failure an alert in the error colour', () => {
    expect(line({ tone: 'alert', text: SAVE_FAILED })).toBe(`<p class="viewer-error" role="alert">${SAVE_FAILED}</p>`);
    expect(rule('viewer-error')).toContain('color: var(--color-text-error)');
  });

  it('shows nothing while there is nothing to say', () => {
    expect(line(undefined)).toBe('');
  });
});

describe('keys on the image', () => {
  const none = { shiftKey: false, altKey: false, metaKey: false, ctrlKey: false };
  const key = (k: string, over: Partial<typeof none> = {}) => ({ key: k, ...none, ...over });

  it('undo and redo with ⌘Z and ⇧⌘Z, or Ctrl on other keyboards, whatever the tool', () => {
    expect(stageKey(key('z', { metaKey: true }), 'highlight')).toEqual({ type: 'undo' });
    expect(stageKey(key('z', { ctrlKey: true }), 'move')).toEqual({ type: 'undo' });
    expect(stageKey(key('Z', { metaKey: true, shiftKey: true }), 'text')).toEqual({ type: 'redo' });
    expect(stageKey(key('y', { ctrlKey: true }), 'crop')).toEqual({ type: 'redo' });
    expect(stageKey(key('z'), 'move')).toEqual({ type: 'none' });
  });

  it('zoom with plus, minus and zero', () => {
    expect(stageKey(key('+'), 'move')).toEqual({ type: 'zoom', factor: expect.any(Number) });
    expect(stageKey(key('='), 'move')).toEqual(stageKey(key('+'), 'move'));
    expect((stageKey(key('-'), 'move') as { factor: number }).factor).toBeLessThan(1);
    expect(stageKey(key('0'), 'highlight')).toEqual({ type: 'toggleFit' });
  });

  it('pan with the arrow keys, further with Shift', () => {
    expect(stageKey(key('ArrowLeft'), 'move')).toEqual({ type: 'pan', dx: expect.any(Number), dy: 0 });
    const step = (stageKey(key('ArrowDown'), 'move') as { dy: number }).dy;
    const far = (stageKey(key('ArrowDown', { shiftKey: true }), 'move') as { dy: number }).dy;
    expect(Math.abs(far)).toBeGreaterThan(Math.abs(step));
    // Down shows what is lower in the image, so the image moves up.
    expect(step).toBeLessThan(0);
  });

  it('start a mark from the keyboard: Enter places text or a rectangle in the middle', () => {
    expect(stageKey(key('Enter'), 'text')).toEqual({ type: 'place' });
    expect(stageKey(key('Enter'), 'redact')).toEqual({ type: 'place' });
    expect(stageKey(key('Enter'), 'crop')).toEqual({ type: 'place' });
    expect(stageKey(key('Enter'), 'move')).toEqual({ type: 'none' });
    expect(stageKey(key('Enter'), 'highlight')).toEqual({ type: 'none' });
  });
});
