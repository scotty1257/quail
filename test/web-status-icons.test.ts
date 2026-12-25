import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { modelTip } from '../web/src/modelpicker';
import { modeLabel, modelLabel, thinkTip } from '../web/src/statusline';
import type { StatusLine } from '../web/src/store';
import { THINK_BUSY_TIP } from '../web/src/thinkmenu';
import { StatusBar } from '../web/src/views/StatusBar';
import { contrast, declared, paint, THEMES, token } from './css';

const status = (o: Partial<StatusLine> = {}): StatusLine => ({
  mode: 'code',
  model: 'ornith-1.5-35b-a3b',
  auto: false,
  planMode: false,
  busy: false,
  think: 'low',
  thinkLevels: ['off', 'low', 'medium', 'high'],
  ...o,
});

/** The status line for a conversation: the model menu's button, the Thinking menu and both switches. */
const bar = (o: Partial<StatusLine> = {}) =>
  renderToStaticMarkup(
    createElement(StatusBar, {
      status: status(o),
      modelButton: { current: null },
      onPickThink: () => {},
      onToggleAuto: () => {},
      onTogglePlan: () => {},
    }),
  );

/** The opening tag of the element named `name`, and what follows it up to its own end. */
const control = (out: string, name: string) => {
  const at = out.indexOf(`aria-label="${name}"`);
  if (at < 0) return '';
  const start = out.lastIndexOf('<', at);
  const tag = /^<(\w+)/.exec(out.slice(start))?.[1] ?? '';
  return out.slice(start, out.indexOf(`</${tag}>`, at) + tag.length + 3);
};

/** The words a tooltip shows: Astryx keeps a hidden copy beside its trigger. */
const tips = (out: string) =>
  [...out.matchAll(/<span id="[^"]*" hidden="" data-astryx-tooltip-description="">([^<]*)<\/span>/g)].map((m) => m[1]);

describe("the status line's names", () => {
  it('say the current value of each control', () => {
    expect(modeLabel('code')).toBe('Mode: code');
    expect(modelLabel('Ornith 1.5 35B-A3B')).toBe('Model: Ornith 1.5 35B-A3B');
  });

  it('tip the model with the id it is routed on and what the button does, or why it waits, as home does', () => {
    expect(modelTip('ornith-1.5-35b-a3b', { busy: false })).toBe('ornith-1.5-35b-a3b · Change the model (/model)');
    expect(modelTip('local/a', { busy: true })).toBe(
      'local/a · Wait for quail to finish, or stop the turn, to change the model.',
    );
  });

  it('tip thinking with its level and what the menu does, or why it waits', () => {
    expect(thinkTip('Thinking: Low', false)).toBe('Thinking: Low · Choose how much the model thinks');
    expect(thinkTip('Thinking: Low', true)).toBe(`Thinking: Low · ${THINK_BUSY_TIP}`);
  });
});

describe('the status line', () => {
  it('shows the mode as a small icon in its colour, named and tipped with the mode, reached by the keyboard', () => {
    const out = bar();
    const mode = control(out, 'Mode: code');
    expect(mode).toMatch(/^<span class="mode-icon" role="img" aria-label="Mode: code" tabindex="0">/);
    expect(mode).toMatch(/<svg[^>]*class="[^"]*iconoir-code\b/);
    // The tip says the words of its name, so Astryx adds no description and the mode is read once.
    expect(tips(out)).toContain('Mode: code');
    expect(mode).not.toContain('aria-describedby');
    // The conversation says which mode it is in (data-mode); one the page does not know leaves the icon the accent.
    expect(declared('.mode-icon', 'color')).toBe('var(--quail-mode, var(--color-accent))');
  });

  it.each(THEMES)('draws the mode and the other icons at 3:1 over the composer, in %s', (theme) => {
    // The composer's glass over the page: the ground the status line sits on.
    const glass = paint('var(--quail-composer-glass)', theme, token('color-background-body')[theme]);
    for (const mode of ['chat', 'code', 'work', 'ask', undefined]) {
      const vars: Record<string, string> = mode ? { 'quail-mode': `var(--quail-mode-${mode})` } : {};
      const fill = paint(declared('.mode-icon', 'background-color') ?? '', theme, glass, vars);
      const ink = paint(declared('.mode-icon', 'color') ?? '', theme, fill, vars);
      expect(contrast(ink, fill), mode).toBeGreaterThanOrEqual(3);
    }
    expect(contrast(paint('var(--color-icon-secondary)', theme, glass), glass)).toBeGreaterThanOrEqual(3);
    expect(declared('.status-icon', 'color')).toBe('var(--color-icon-secondary)');
  });

  it('draws each mode with its own icon', () => {
    const icons = { chat: 'chat-bubble', code: 'code', work: 'page', ask: 'chat-bubble-question' } as const;
    for (const [mode, icon] of Object.entries(icons)) {
      const out = control(bar({ mode: mode as StatusLine['mode'] }), `Mode: ${mode}`);
      expect(out, mode).toMatch(new RegExp(`<svg[^>]*class="[^"]*iconoir-${icon}[ "]`));
    }
  });

  it('shows the model as an icon button named by the model, which the model menu opens at', () => {
    const out = bar();
    const model = control(out, 'Model: Ornith 1.5 35B-A3B');
    expect(model).toMatch(/^<button type="button" [^>]*class="[^"]*\bstatus-icon\b/);
    // Its icon is the model's lab's mark, the one its row has in the menu, not a generic chip.
    expect(model).toMatch(/<svg class="lab-mark"/);
    expect(model).toContain('<image href=');
    expect(model).not.toContain('iconoir-cpu');
    // An icon, not a chip: the name is not drawn as words.
    expect(out).not.toContain('>Ornith 1.5 35B-A3B<');
    // The tooltip describes the button to a screen reader, so it says what the name does not: the name is read once.
    expect(tips(out)).toContain('ornith-1.5-35b-a3b · Change the model (/model)');
    expect(tips(out).join(' ')).not.toContain('Model: Ornith');
    const described = /aria-describedby="([^"]*)"/.exec(model)?.[1];
    expect(out).toMatch(new RegExp(`<span id="${described}"[^>]*>ornith-1\\.5-35b-a3b · Change the model`));
  });

  it("draws the lab's mark from the model's id, and sparks for a model whose lab has no mark", () => {
    const claude = control(bar({ model: 'openrouter/anthropic/claude-sonnet-4.5' }), 'Model: Claude Sonnet 4.5');
    expect(claude).toMatch(/<svg class="lab-mark"[^>]*><path /);
    const unknown = control(bar({ model: 'local/mystery' }), 'Model: Mystery');
    expect(unknown).not.toContain('lab-mark');
    expect(unknown).toMatch(/<svg[^>]*class="[^"]*iconoir-sparks\b/);
  });

  it('turns the model button off while a turn runs, and says why', () => {
    const out = bar({ busy: true });
    expect(control(out, 'Model: Ornith 1.5 35B-A3B')).toMatch(/^<button[^>]*(disabled|aria-disabled="true")/);
    expect(tips(out)).toContain(
      'ornith-1.5-35b-a3b · Wait for quail to finish, or stop the turn, to change the model.',
    );
  });

  it('shows thinking as an icon button that opens its menu, named by the level', () => {
    const out = bar();
    const think = control(out, 'Thinking: Low');
    expect(think).toMatch(/^<button type="button" [^>]*class="[^"]*\bstatus-icon\b/);
    expect(think).toContain('aria-haspopup="menu"');
    expect(think).toMatch(/<svg[^>]*class="[^"]*iconoir-brain\b/);
    expect(out).not.toContain('>Thinking: Low<');
    expect(tips(out)).toContain('Thinking: Low · Choose how much the model thinks');
    expect(tips(bar({ busy: true }))).toContain(`Thinking: Low · ${THINK_BUSY_TIP}`);
  });

  /** What a dot's attributes draw: a solid dot, a ring, or nothing anyone can see. */
  const drawnAs = (attrs: string) => {
    if (attrs.includes('fill="currentColor"')) return 'full';
    return attrs.includes('stroke="currentColor"') && /stroke-width="0?\.?[1-9]/.test(attrs) ? 'ring' : 'invisible';
  };

  /** The dots under the brain, in the order drawn: 'full' for a filled one, 'ring' for a hollow one. */
  const dots = (out: string) => {
    const svg = /<svg class="think-dots"[^>]*>(.*?)<\/svg>/.exec(out)?.[1] ?? '';
    return [...svg.matchAll(/<circle([^>]*)>/g)].map(([, attrs]) => drawnAs(attrs));
  };

  it.each([
    ['Off', false, ['ring', 'ring', 'ring']],
    ['Low', 'low', ['full', 'ring', 'ring']],
    ['Medium', 'medium', ['full', 'full', 'ring']],
    ['High', 'high', ['full', 'full', 'full']],
  ] as const)('counts the level in dots under the brain: %s', (label, think, drawn) => {
    const out = control(bar({ think }), `Thinking: ${label}`);
    // The brain first, then the dots, in a column: under it, not beside it.
    expect(out).toMatch(/<svg[^>]*class="[^"]*iconoir-brain\b.*<svg class="think-dots"/);
    expect(declared('.think-icon', 'flex-direction')).toBe('column');
    expect(dots(out)).toEqual(drawn);
    // The name says the level already, so a screen reader is not told about the dots.
    expect(out).toMatch(/<svg class="think-dots"[^>]*aria-hidden="true"/);
  });

  it('fills every dot for a model that only turns thinking on', () => {
    const thinkLevels: StatusLine['thinkLevels'] = ['off', 'high'];
    expect(dots(control(bar({ think: true, thinkLevels }), 'Thinking: On'))).toEqual(['full', 'full', 'full']);
    expect(dots(control(bar({ think: false, thinkLevels }), 'Thinking: Off'))).toEqual(['ring', 'ring', 'ring']);
  });

  it('keeps the dots while a turn runs, when the button is off and dimmed', () => {
    const out = control(bar({ busy: true, think: 'medium' }), 'Thinking: Medium');
    expect(out).toMatch(/^<button[^>]*(disabled|aria-disabled="true")/);
    expect(dots(out)).toEqual(['full', 'full', 'ring']);
  });

  it.each(THEMES)('draws thinking in the accent while it is on, at 3:1 over the composer, in %s', (theme) => {
    expect(control(bar({ think: 'low' }), 'Thinking: Low')).toContain('<span class="think-icon" data-on="">');
    expect(control(bar({ think: false }), 'Thinking: Off')).toContain('<span class="think-icon">');
    // Off takes the button's own grey, which the test above measures.
    expect(declared('.think-icon', 'color')).toBeUndefined();
    const glass = paint('var(--quail-composer-glass)', theme, token('color-background-body')[theme]);
    const ink = paint(declared('.think-icon[data-on]', 'color') ?? '', theme, glass);
    expect(contrast(ink, glass)).toBeGreaterThanOrEqual(3);
  });

  it('puts them first, mode, model then thinking, and keeps the switches after them as they were', () => {
    const out = bar({ mode: 'code' });
    const order = ['Mode: code', 'Model: Ornith 1.5 35B-A3B', 'Thinking: Low', '>Auto<', '>Plan<'];
    const places = order.map((needle) => out.indexOf(needle));
    expect(places.every((at) => at >= 0)).toBe(true);
    expect(places).toEqual([...places].sort((a, b) => a - b));
    // No chips are left in the line.
    for (const chip of ['composer-pick', 'mode-badge']) expect(out).not.toContain(chip);
  });
});

describe("the status line's switches", () => {
  /** Each switch input in the line, with the label drawn beside it and the name a screen reader hears. */
  const switches = (out: string) =>
    [...out.matchAll(/<input id="([^"]+)" type="checkbox" role="switch"([^>]*)>/g)].map(([, id, attrs]) => {
      const drawn = new RegExp(`<label for="${id}"[^>]*><span[^>]*>([^<]+)</span></label>`).exec(out)?.[1];
      const by = /aria-labelledby="([^"]+)"/.exec(attrs)?.[1];
      const named = by ? new RegExp(`<span id="${by}" hidden="">([^<]+)</span>`).exec(out)?.[1] : drawn;
      return { drawn, named };
    });

  it('show a word each, so on a phone the line takes two rows of the footer, not three', () => {
    // At 390px "Auto-approve" and "Plan first" each took a row of their own under the icons: the composer was 195px
    // and a docked card left 240px of transcript.
    expect(switches(bar({ mode: 'code' })).map((s) => s.drawn)).toEqual(['Auto', 'Plan']);
  });

  it('keep their full names for a screen reader, each beginning with the word drawn', () => {
    for (const { drawn, named } of switches(bar({ mode: 'code' }))) {
      expect(named?.startsWith(drawn ?? '-')).toBe(true);
    }
    expect(switches(bar({ mode: 'code' })).map((s) => s.named)).toEqual(['Auto-approve', 'Plan first']);
  });

  it('keep their tooltips, and say why they are off while an approval waits', () => {
    const tipped = tips(bar({ mode: 'code' }));
    expect(tipped).toContain('Approve edits and commands without asking');
    expect(tipped).toContain('Plan the change before editing anything');
    const waiting = renderToStaticMarkup(
      createElement(StatusBar, {
        status: status({ mode: 'code' }),
        modelButton: { current: null },
        onToggleAuto: () => {},
        onTogglePlan: () => {},
        approvalWaiting: true,
      }),
    );
    expect(switches(waiting).map((s) => s.named)).toEqual(['Auto-approve', 'Plan first']);
  });

  it('say Auto and Plan on a wide window too, not their full names', () => {
    const wide = switches(bar({ mode: 'code' }));
    expect(wide.map((s) => s.drawn)).toEqual(['Auto', 'Plan']);
    expect(wide.map((s) => s.named)).toEqual(['Auto-approve', 'Plan first']);
  });
});
