import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clockSaid } from '../src/autonomy/said';
import { noticeText } from '../src/interaction/assistant';
import type { AssistantNotice } from '../src/keeper/types';

/** What a notification says. By default it names nothing, since it shows on a locked screen. */

const at = (hour: number, minute = 0, day = 28) => new Date(2026, 11, day, hour, minute).getTime();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: at(14, 22) });
});
afterEach(() => {
  vi.useRealTimers();
});

const TITLE = 'Send a mail to ana@example.com';
const HELD = { what: 'held', effect: 4, due: at(14, 32), title: TITLE } as const;
const said = (n: AssistantNotice, details = false) => {
  const { title, body } = noticeText(n, details);
  return `${title} / ${body}`;
};

describe('a notification', () => {
  it.each<[AssistantNotice, string]>([
    [{ what: 'waiting', count: 1, title: TITLE }, 'Quail is waiting for you / An action needs your answer.'],
    [{ what: 'waiting', count: 3 }, 'Quail is waiting for you / 3 actions need your answer.'],
    [HELD, 'Quail is about to send something / It goes out at 14:32.'],
    [
      { ...HELD, due: at(8, 14, 29), again: true },
      'Quail is about to send something / It was held while you were away. It goes out at 08:14 on 29 December.',
    ],
    [{ ...HELD, due: at(16, 10), screen: true }, 'Quail is about to use your screen / It starts at 16:10.'],
    [
      { ...HELD, due: at(16, 10), screen: true, again: true },
      'Quail is about to use your screen / It was held while you were away. It starts at 16:10.',
    ],
    [
      { what: 'unknown', effect: 4, title: TITLE },
      "Quail isn't sure something was sent / Look at it on the Assistant page.",
    ],
    [
      { what: 'failed', effect: 4, title: TITLE },
      "Something you planned wasn't sent / Ask for it again on the Assistant page, or type quail assistant again 4.",
    ],
    [
      { what: 'failed', effect: 4, how: 'over' },
      "Something you planned wasn't sent / Ask for it again on the Assistant page, or type quail assistant again 4.",
    ],
    [
      { what: 'failed', effect: 4, how: 'again', title: TITLE },
      "Something you planned needs your answer again / It hasn't been sent. Open the Assistant page to read why.",
    ],
    [
      { what: 'failed', effect: 4, how: 'late', title: TITLE },
      "Something you planned is late / Quail can't look for new mail, so it doesn't know whether they have written again. Check Mail on the Assistant page, or press Send now there.",
    ],
    [
      { what: 'failed', effect: 4, how: 'replaced', title: TITLE },
      "Quail isn't sure something you planned was sent / Its records were replaced. Look in your sent mail before you ask for it again.",
    ],
    [
      { what: 'failed', effect: 4, how: 'unreadable' },
      "Something you planned wasn't sent / Quail can't read it any more. Write it again, or ask quail to.",
    ],
    [
      { what: 'source', source: 'calendar' },
      "Quail can't read your calendar any more / Open the Assistant page to see why.",
    ],
    [
      { what: 'nudge', nudge: 1, kind: 'reply', title: 'Ana asks', text: 'Lunch?' },
      'Quail has something for you / Open the Assistant page to see it.',
    ],
    [
      { what: 'nudge', nudge: 1, kind: 'reply', title: 'Ana asks', text: 'Lunch?', more: 2 },
      'Quail has 3 things for you / Open the Assistant page to see them.',
    ],
    [
      { what: 'nudge', nudge: 1, kind: 'leave', title: 'Leave by 13:20', text: 'Dentist' },
      'Time to leave / Open Quail to see where to.',
    ],
    [
      { what: 'mission', id: 7, came: 'done', title: 'Boiler' },
      'A mission is done / Open the Assistant page to see what came of it.',
    ],
    [
      { what: 'mission', id: 7, came: 'back', title: 'Boiler' },
      'A mission is back with you / Open the Assistant page to see where it stands.',
    ],
  ])('names nothing the owner didn’t ask to see there: %o', (notice, text) => {
    expect(said(notice)).toBe(text);
  });

  it.each<[AssistantNotice, string]>([
    [
      { what: 'waiting', count: 1, title: TITLE },
      'Quail is waiting for you / Send a mail to ana@example.com. It needs your answer.',
    ],
    [HELD, 'Quail is about to send a mail to ana@example.com / It goes out at 14:32.'],
    [
      { what: 'unknown', effect: 4, title: TITLE },
      "Quail isn't sure this was done / Send a mail to ana@example.com. Look at it on the Assistant page.",
    ],
    [
      { what: 'failed', effect: 4, title: TITLE },
      "Quail didn't send what you planned / Send a mail to ana@example.com. Ask for it again on the Assistant page, or type quail assistant again 4.",
    ],
    [
      { what: 'failed', effect: 4, how: 'again', title: TITLE },
      "What you planned needs your answer again / Send a mail to ana@example.com. It hasn't been sent. Open the Assistant page to read why.",
    ],
    [{ what: 'nudge', nudge: 1, kind: 'reply', title: 'Ana asks', text: 'Lunch?' }, 'Ana asks / Lunch?'],
    [
      { what: 'nudge', nudge: 1, kind: 'reply', title: 'Ana asks', text: 'Lunch?', more: 2 },
      'Ana asks / Lunch? And 2 more on the Assistant page.',
    ],
    [{ what: 'nudge', nudge: 1, kind: 'leave', title: 'Leave by 13:20', text: 'Dentist' }, 'Leave by 13:20 / Dentist'],
    [
      { what: 'mission', id: 7, came: 'done', title: 'Boiler' },
      'A mission is done: Boiler / Open the Assistant page to see what came of it.',
    ],
  ])('says what it is about once the owner allowed that: %o', (notice, text) => {
    expect(said(notice, true)).toBe(text);
  });

  it('says as little when it was given no title', () => {
    const { title: _, ...untitled } = HELD;
    expect(said(untitled, true)).toBe(said(HELD));
    expect(said({ what: 'waiting', count: 2, title: TITLE }, true)).toBe(
      'Quail is waiting for you / 2 actions need your answer.',
    );
  });

  it('says which summary it is, and what is in it', () => {
    const digest = (count: number, events: boolean, day: 'today' | 'tomorrow') =>
      said({ what: 'digest', digest: 1, count, events, day });
    // It may go up long after it was made, so the clock says nothing of it.
    for (const now of [at(8, 4), at(18, 0)]) {
      vi.setSystemTime(now);
      expect(digest(2, true, 'today')).toBe("Your morning summary / 2 things, and what's on today.");
      expect(digest(1, false, 'today')).toBe('Your morning summary / 1 thing.');
      expect(digest(0, true, 'tomorrow')).toBe("Your evening summary / What's on tomorrow.");
      expect(digest(0, false, 'tomorrow')).toBe('Your evening summary / Nothing new.');
    }
  });

  it('gives a time as the cards and the terminal do', () => {
    for (const due of [at(14, 32), at(9, 5), at(0, 0, 29), at(23, 59, 31), at(8, 0, 1)])
      expect(noticeText({ ...HELD, due }, false).body).toBe(`It goes out at ${clockSaid(due, Date.now())}.`);
  });
});
