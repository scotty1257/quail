import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { Connection } from '../web/src/connection';
import type { AppIcon } from '../web/src/icons';
import { Conversations, type ThinkLevel } from '../web/src/store';
import { THINK_BUSY_TIP, thinkButtonLabel, thinkDots, thinkItems, thinkLine } from '../web/src/thinkmenu';
import { ThinkMenu } from '../web/src/views/ThinkMenu';

/** The rows the menu was last given: Astryx draws them only once the menu is open. */
const menu = vi.hoisted(() => ({ items: [] as { icon?: AppIcon }[] }));
vi.mock('@astryxdesign/core/DropdownMenu', () => ({
  DropdownMenu: (p: { items: typeof menu.items }) => {
    menu.items = p.items;
    return null;
  },
}));

describe('the level and levels from the open and attach replies', () => {
  const replying = (reply: Record<string, unknown>) =>
    ({
      onEvent: () => {},
      onState: () => {},
      onSaved: () => {},
      follow: () => {},
      request: async () => reply,
    }) as unknown as Connection;
  const levels = ['off', 'low', 'medium', 'high'];

  it('reads them from the open reply, so the menu shows before anything changes', async () => {
    const conversations = new Conversations(
      replying({ sessionId: 's1', mode: 'chat', model: 'm', think: 'low', thinkLevels: levels }),
    );
    const status = conversations.get(await conversations.open({ cwd: '/srv/notes', mode: 'chat' }))?.status;
    expect(status).toMatchObject({ think: 'low', thinkLevels: levels });
  });

  it('reads them from an attach reply, so a reloaded page shows the menu', async () => {
    const conversations = new Conversations(replying({ mode: 'chat', model: 'm', think: true, thinkLevels: levels }));
    await conversations.attach('s1');
    expect(conversations.get('s1')?.status).toMatchObject({ think: true, thinkLevels: levels });
  });

  it('leaves out a level or a list it cannot name', async () => {
    for (const [think, thinkLevels] of [
      ['extreme', ['off', 'extreme']],
      [1, 'high'],
      [null, [1]],
    ]) {
      const conversations = new Conversations(
        replying({ sessionId: 's1', mode: 'chat', model: 'm', think, thinkLevels }),
      );
      const status = conversations.get(await conversations.open({ cwd: '/srv/notes', mode: 'chat' }))?.status;
      expect(status?.think, JSON.stringify(think)).toBeUndefined();
      expect(status?.thinkLevels, JSON.stringify(thinkLevels)).toBeUndefined();
    }
  });
});

describe('thinkItems', () => {
  it('labels the four levels and marks the current one', () => {
    expect(thinkItems({ think: 'low', thinkLevels: ['off', 'low', 'medium', 'high'] })).toEqual([
      { level: 'off', label: 'Off', current: false },
      { level: 'low', label: 'Low', current: true },
      { level: 'medium', label: 'Medium', current: false },
      { level: 'high', label: 'High', current: false },
    ]);
  });

  it('calls high "On" when the model only takes off and high', () => {
    expect(thinkItems({ think: false, thinkLevels: ['off', 'high'] })).toEqual([
      { level: 'off', label: 'Off', current: true },
      { level: 'high', label: 'On', current: false },
    ]);
  });

  it('reads think: true as high and think: false as off', () => {
    const levels = ['off', 'high'] as const;
    expect(thinkItems({ think: true, thinkLevels: [...levels] }).find((i) => i.current)?.level).toBe('high');
    expect(thinkItems({ think: false, thinkLevels: [...levels] }).find((i) => i.current)?.level).toBe('off');
  });

  it('is empty without levels, so the menu stays hidden', () => {
    expect(thinkItems({ think: true })).toEqual([]);
    expect(thinkItems({ think: true, thinkLevels: [] })).toEqual([]);
  });
});

describe('thinkLine', () => {
  it('is the /think command for the level', () => {
    expect(thinkLine('low')).toBe('/think low');
    expect(thinkLine('off')).toBe('/think off');
  });
});

describe('thinkButtonLabel', () => {
  it('names the current item', () => {
    const items = thinkItems({ think: 'low', thinkLevels: ['off', 'low', 'high'] });
    expect(thinkButtonLabel(items)).toBe('Thinking: Low');
  });

  it('is plain "Thinking" when no item is current', () => {
    expect(thinkButtonLabel(thinkItems({ think: false, thinkLevels: ['low', 'high'] }))).toBe('Thinking');
  });
});

describe('thinkDots', () => {
  it.each([
    [undefined, 0],
    [false, 0],
    ['low', 1],
    ['medium', 2],
    ['high', 3],
    [true, 3],
  ] as const)('fills the dots for %s: %i', (think, dots) => {
    expect(thinkDots(think)).toBe(dots);
  });
});

describe('the menu', () => {
  it('starts every label on the same edge: a row without the tick keeps its room', () => {
    const status = { think: 'low' as const, thinkLevels: ['off', 'low', 'high'] as ThinkLevel[], busy: false };
    renderToStaticMarkup(createElement(ThinkMenu, { status, onPick: () => {} }));
    const icons = menu.items.map(({ icon }) => (icon ? renderToStaticMarkup(createElement(icon)) : 'none'));
    expect(icons.map((svg) => /iconoir-(\w+)/.exec(svg)?.[1])).toEqual(['blank', 'check', 'blank']);
  });
});

describe('THINK_BUSY_TIP', () => {
  it('says when to change thinking, without naming a command that would wait', () => {
    expect(THINK_BUSY_TIP).toBe('Change thinking when Quail is done');
  });
});
