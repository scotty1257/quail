import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { noticeSaid } from '../electron/engine-core';
import type { Label } from '../src/autonomy/label';
import { OWNER_SAID, UNLABELLED } from '../src/autonomy/label';
import { type Config, readConfig } from '../src/config';
import { factsOf } from '../src/initiative/deliver';
import { lineOf, NO_MODEL_READS } from '../src/initiative/look';
import { DELIVER, DIGEST, nudgesRunner } from '../src/initiative/nudges';
import { LOOKS_PER_DAY } from '../src/initiative/sort';
import { MISSING_JOB, type Said, seeToWishes, understood, unfit, wishesDue } from '../src/initiative/wants';
import { isTrusted } from '../src/initiative/whose';
import { noticeText } from '../src/interaction/assistant';
import type { AssistantNotice, InboxItem, Job } from '../src/keeper/types';
import type { MailIn } from '../src/mail/data';
import { configPath } from '../src/paths';
import * as store from '../src/store/assistant';
import { closeDb, getDb } from '../src/store/db';
import * as nudges from '../src/store/nudges';
import {
  addNudge,
  addTone,
  addWant,
  dropNudge,
  type NewNudge,
  type NewWant,
  nudgesAbout,
  openWants,
  readNudge,
  refuseNotice,
} from '../src/store/nudges';
import { realTempDir } from './helpers';

vi.mock('../src/store/nudges', async (real) => {
  const actual = await real<typeof nudges>();
  const { addNudge, dropNudge, openWants } = actual;
  return { ...actual, addNudge: vi.fn(addNudge), dropNudge: vi.fn(dropNudge), openWants: vi.fn(openWants) };
});

/**
 * Wishes (docs/superpowers/specs/2026-12-27-assistant/spec-initiative.md, 7): what code takes of what a model made of
 * the owner's words, and what becomes of a wish: met once, missing once, and never both. No model is anywhere here.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Monday 28 December 2026, or another day, on this Mac's clock. */
const at = (hour: number, minute = 0, day = 28) => new Date(2026, 11, day, hour, minute).getTime();
const NOW = at(10);
const SHOP = 'faktura@vattenfall.se';

const HALF = /can't read the address/;

describe('what the words may ask for', () => {
  const SAID: Said = { about: 'mail', who: '', when: 'soon', every: false, by: '' };
  const made = (words: string, said: Partial<Said> = {}, now = NOW, hasSummaries = true, canProve = true) =>
    understood(words, { ...SAID, ...said }, { now, hasSummaries, canProve });
  const want = (words: string, said: Partial<Said> = {}, now = NOW): NewWant => {
    const u = made(words, said, now);
    if ('problem' in u) throw new Error(u.problem);
    return u.want;
  };
  const problem = (words: string, said: Partial<Said> = {}, now = NOW, hasSummaries = true) => {
    const u = made(words, said, now, hasSummaries);
    return 'problem' in u ? u.problem : undefined;
  };

  it('stores the words as typed, for a name from anybody, once, at a pause, for 90 days', () => {
    expect(want('the invoice from Vattenfall comes', { who: 'Vattenfall' })).toEqual({
      ...{ words: 'the invoice from Vattenfall comes', channel: 'break', again: false },
      ...{ label: OWNER_SAID, until: NOW + 90 * DAY },
    });
  });

  it('takes a sender only when it stands in the words, whole', () => {
    expect(want('mail from ana@example.com', { who: 'ana@example.com' }).who).toBe('ana@example.com');
    // The model names a wider sender, another one, one nobody wrote, or none.
    for (const who of ['example.com', 'eve@evil.example', 'ample.com', ''])
      expect(want('mail from ana@example.com', { who }).who, who).toBe('ana@example.com');
    for (const who of ['vattenfall.se', 'eve@evil.example', '@gmail.com'])
      expect(want('the invoice from Vattenfall comes', { who }).who, who).toBeUndefined();
    expect(want('mail from @Vattenfall.SE', {}).who).toBe('vattenfall.se');
    expect(want('the file report.pdf comes', {}).who).toBeUndefined();
  });

  it('asks again rather than choosing among senders, or reading half an address', () => {
    expect(problem('mail from ana@example.com or bo@example.com', { who: 'ana@example.com' })).toMatch(/one address/);
    for (const words of ['mail from ána@example.com', 'mail from ana@exämple.com', 'mail from ana@localhost'])
      expect(problem(words), words).toMatch(/can't read the address/);
    for (const who of ['ller.de', 'müller.de', '']) expect(problem('mail from müller.de', { who }), who).toMatch(HALF);
  });

  it('reads an address whole or not at all, however it is written', () => {
    expect(want("mail from o'brien@example.com, wake me").who).toBe("o'brien@example.com");
    for (const [words, who] of [
      ['mail from <ana@example.com>.', 'ana@example.com'],
      ['mail (from "vattenfall.se")', 'vattenfall.se'],
      ["ana@example.com's answer", 'ana@example.com'],
      ['mail from first_last+x@example.com!', 'first_last+x@example.com'],
    ])
      expect(want(words).who, words).toBe(who);
    for (const [words, who] of [
      // An accent typed as a sign of its own, after the letter it belongs to.
      ['mail from mu\u0308ller@example.com, wake me', 'ller@example.com'],
      ['mail from mu\u0308ller.de, wake me', 'ller.de'],
      ['mail from vattenfall.se\u0301, wake me', 'vattenfall.se'],
      ['mail from vattenfall.se_evil.example', 'vattenfall.se'],
      ['mail from vattenfall.se\u2024evil.example', 'vattenfall.se'],
      ['mail from vattenfall.se\u3002evil.example', 'vattenfall.se'],
      ['mail from v\u0430ttenfall.se', 'v\u0430ttenfall.se'],
      ['mail when v\u0430ttenfall.se writes', 'v\u0430ttenfall.se'],
      ['mail from ana@example.com/bo', 'ana@example.com'],
      ['mail from ana@b@example.com', 'b@example.com'],
      ['mail from ana(at)x@example.com', 'x@example.com'],
    ])
      expect(problem(words, { who }), words).toMatch(HALF);
    expect(problem('mail when mu\u0308ller.de writes', { who: 'm\u00fcller.de' })).toMatch(HALF);
    // A file or a number with a dot is no address.
    expect(want('the invoice över.pdf of 3.50 comes', { who: 'Ana' }).who).toBeUndefined();
  });

  it('takes a day for no sender, and a second sender for one', () => {
    for (const [words, by] of [
      ['the invoice comes by 8.jan', '2027-01-08'],
      ['the invoice comes by 8.Jan.2027', '2027-01-08'],
      ['the invoice comes by 31.Dec', '2026-12-31'],
      ['the invoice comes by 31.December', '2026-12-31'],
    ]) {
      expect(want(words, { by, who: '8.jan' }), words).toMatchObject({ missingBy: expect.any(Number) });
      expect(want(words, { by, who: '8.jan' }).who, words).toBeUndefined();
    }
    expect(want('the invoice from vattenfall.se by 8.jan', { by: '2027-01-08' }).who).toBe('vattenfall.se');
    for (const words of [
      'ana@example.com or vattenfall.se',
      'vattenfall.se, shop.example',
      'vattenfall.se and bo@x.example',
    ])
      expect(problem(`mail from ${words}`), words).toMatch(/one address/);
  });

  it('takes no domain where anybody can have an address', () => {
    for (const who of [
      'gmail.com',
      'icloud.com',
      'fastmail.com',
      'co.uk',
      'com.au',
      'hotmail.co.uk',
      'live.se',
      'proton.me',
      'gmx.de',
      'web.de',
    ])
      expect(problem(`mail from ${who}, wake me`, { who, when: 'at_once' }), who).toBe(
        `Anybody can have an address at ${who}. Write the whole address, like ana@example.com.`,
      );
    expect(want('mail from ana@gmail.com', {}).who).toBe('ana@gmail.com');
    expect(want('mail from shop.co.uk', {}).who).toBe('shop.co.uk');
  });

  it('is loud only when the words ask for it and name an address or a domain', () => {
    const loud = { when: 'at_once' } as const;
    expect(want('mail from vattenfall.se, wake me', { ...loud, who: 'vattenfall.se' }).channel).toBe('now');
    expect(want('mail from vattenfall.se', { ...loud, who: 'vattenfall.se' }).channel).toBe('break');
    expect(want("mail from vattenfall.se, but don't wake me", loud).channel).toBe('break');
    expect(want('the invoice from Vattenfall, at once', { ...loud, who: 'Vattenfall' }).channel).toBe('break');
  });

  it('is not loud when any of the words say not to be', () => {
    const who = 'vattenfall.se';
    for (const words of [
      'mail from vattenfall.se, tell me at once but not at night',
      "mail from vattenfall.se, tell me at once but don't wake me",
      'tell me immediately when vattenfall.se writes, never at night',
      'mail from vattenfall.se at once, never, ever at night',
      'mail from vattenfall.se right away, except at night',
      'mail from vattenfall.se right away, but let me sleep',
      'mail from vattenfall.se immediately, just not during the night',
      'mail from vattenfall.se instantly, I can’t be woken at night',
      'mail from vattenfall.se at once, only in the daytime',
    ]) {
      const u = made(words, { who, when: 'at_once' });
      if ('problem' in u) throw new Error(u.problem);
      expect(u.want.channel, words).toBe('break');
      expect(u.lines.join(), words).toContain('at the next pause in what you do. Not in your quiet hours.');
    }
    for (const words of [
      'mail from vattenfall.se at once, day or night',
      'mail from vattenfall.se, even at night',
      'mail from vattenfall.se, day and night, at once',
      'wake me in the middle of the night when vattenfall.se writes',
      'mail from vattenfall.se, wake me during the night too',
      'mail from vattenfall.se, but tell me at once',
    ])
      expect(want(words, { who, when: 'at_once' }).channel, words).toBe('now');
  });

  it('is not loud when the words limit when, and says how to ask for more', () => {
    const who = 'vattenfall.se';
    for (const limit of [
      ...[', only during office hours', ', but only when I am awake', ', unless it is late', ' except after 22:00'],
      ...[
        ' between 9 and 5',
        ', but let me rest',
        ' until 22',
        ' after breakfast',
        ' before dinner',
        ' during the day',
      ],
      ", but don't wake me in the middle of the night",
    ]) {
      const words = `mail from vattenfall.se, tell me at once${limit}`;
      expect(want(words, { who, when: 'at_once' }).channel, limit).toBe('break');
    }
    expect(want('between 9 and 5, tell me at once of mail from vattenfall.se', { who, when: 'at_once' }).channel).toBe(
      'break',
    );
    // No wish to be woken, though it names the night.
    const hates = 'mail from vattenfall.se at once, I hate to wake up in the middle of the night';
    expect(want(hates, { who, when: 'at_once' }).channel).toBe('break');
    const u = made('mail from vattenfall.se at once, only when I am awake', { who, when: 'at_once' });
    expect('lines' in u && u.lines).toContain(
      'Quail tells you at the next pause in what you do. Not in your quiet hours. To be woken too, write "at once" and nothing that limits when.',
    );
  });

  it('is for every time only when the words say so', () => {
    expect(want('the invoice comes', { every: true }).again).toBe(false);
    expect(want('every invoice that comes', { every: true }).again).toBe(true);
    expect(want('every invoice that comes').again).toBe(false);
    // What can't mean anything else counts though the model missed it, as a local one did.
    for (const words of ['news from example.org comes, whenever there is some', 'a bill comes, every time'])
      expect(want(words).again, words).toBe(true);
  });

  it('ends the day at its midnight on this Mac’s clock, in whole milliseconds', () => {
    const { missingBy, until } = want('it comes by 8 January', { by: '2027-01-08' });
    expect(missingBy).toBe(new Date(2027, 0, 9).getTime());
    expect(Number.isInteger(missingBy) && Number.isInteger(until)).toBe(true);
    // Today still counts until it is over.
    expect(want('it comes today', { by: '2026-12-28' }, at(23, 59)).missingBy).toBe(at(0, 0, 29));
    // By date and not by 24 hours, where the clock changes in between.
    const late = want('it comes by 28 March', { by: '2027-03-28' });
    expect(late.missingBy).toBe(new Date(2027, 2, 29).getTime());
    expect(late.until).toBeGreaterThan(late.missingBy ?? 0);
  });

  it('reads Christmas as a day', () => {
    const now = new Date(2026, 11, 1, 10).getTime();
    expect(want('it comes by Christmas', { by: '2026-12-25' }, now).missingBy).toBe(at(0, 0, 26));
    expect(problem('it comes by Christmas', { by: '2026-12-31' }, now)).toBe(NOT_A_DAY);
  });

  const NOT_A_DAY = "Quail didn't understand the day. Write it like 8 January, at most 90 days ahead.";

  it('refuses a day that is past, far off or none', () => {
    for (const [words, by] of [
      ['it comes by 27 December', '2026-12-27'],
      ['it comes by 27 December', ''],
      ['it comes by 30 April', '2027-04-30'],
      ['it comes by 30 February', '2026-02-30'],
      ['it comes by 8 January 2026', '2026-01-08'],
      ['it comes by 8 January 2026', '2027-01-08'],
      ['it comes next week', 'Friday'],
      ['it comes next week', '0'],
    ])
      expect(problem(words, { by }), `${words}, ${by}`).toBe(NOT_A_DAY);
  });

  it('takes no day from the model that the words don’t have', () => {
    for (const by of ['2027-01-20', '2026-12-27', 'soon'])
      expect(want('the invoice from vattenfall.se comes', { by }).missingBy, by).toBeUndefined();
    // And says so, or they would wait for a word that never comes.
    const none = "Quail read no day in it, so it won't tell you if it hasn't come. Write one like 8 January.";
    const linesFor = (by: string) => {
      const u = made('the invoice comes before Easter', { by });
      return 'problem' in u ? [] : u.lines;
    };
    expect(linesFor('2027-03-27')).toContain(none);
    for (const by of ['', 'none']) expect(linesFor(by)).not.toContain(none);
    expect(want('mail from shop@15th.example', { by: '2027-01-15' }).missingBy).toBeUndefined();
    expect(want('invoice 20 from shop20.example comes', { by: '2027-01-20' }).missingBy).toBeUndefined();
  });

  /** The end of a day as it is stored. */
  const endOfDay = (by: string) => {
    const [year, month, day] = by.split('-').map(Number);
    return new Date(year, month - 1, day + 1).getTime();
  };

  it('takes a day that code is sure of from the words, whatever the model made of it', () => {
    // Today is Monday 28 December 2026.
    for (const [words, right, wrong] of [
      ['by 8 January', '2027-01-08', '2027-01-18'],
      ['by 8.jan', '2027-01-08', '2027-01-18'],
      ['by January 8th', '2027-01-08', '2027-02-08'],
      ['by 2027-01-08', '2027-01-08', '2027-01-10'],
      ['by the 15th', '2027-01-15', '2027-02-15'],
      ['before the 15th', '2027-01-14', '2027-01-13'],
      ['before 1 January', '2026-12-31', '2026-12-30'],
      ['by Friday', '2027-01-01', '2027-01-02'],
      ['before Friday', '2026-12-31', '2026-12-30'],
      ['within 3 days', '2026-12-31', '2027-01-03'],
      ['within two weeks', '2027-01-11', '2027-01-20'],
      ['by the end of the month', '2026-12-31', '2027-01-31'],
      ['the 5th invoice, by 8 January', '2027-01-08', '2027-01-05'],
      ['by end of month', '2026-12-31', '2027-01-31'],
      ['by month end', '2026-12-31', '2026-12-30'],
      ['by the end of the day', '2026-12-28', '2026-12-29'],
      ['within a month', '2027-01-28', '2027-02-28'],
      ['within 48 hours', '2026-12-30', '2027-01-02'],
      ['within fourteen days', '2027-01-11', '2027-01-04'],
      ['before this Friday', '2026-12-31', '2026-12-30'],
      ['by Friday 8 January', '2027-01-08', '2027-01-01'],
      ['by Friday, 29 January', '2027-01-29', '2027-01-01'],
      ['by 28 March', '2027-03-28', '2027-01-28'],
      ['of 3.50 euros by Friday', '2027-01-01', '2027-03-05'],
      ['by 8 January 2027', '2027-01-08', '2027-01-07'],
      ['by 15/1', '2027-01-15', '2027-01-14'],
      ['until Friday', '2027-01-01', '2027-01-08'],
      ['no later than 8 January', '2027-01-08', '2027-01-09'],
      ['on Friday at the latest', '2027-01-01', '2026-12-31'],
      ['by 5 pm on Friday', '2027-01-01', '2026-12-31'],
      ['by this Friday', '2027-01-01', '2027-01-08'],
      ['by Friday next week', '2027-01-08', '2027-01-01'],
      ['by the 15th of January', '2027-01-15', '2027-01-16'],
      ['by the end of the month with the bill', '2026-12-31', '2027-01-31'],
      ['by the end of next month', '2027-01-31', '2027-01-30'],
      ['by the end of the year', '2026-12-31', '2027-01-01'],
      ['by tomorrow morning', '2026-12-29', '2026-12-28'],
      ['with the 2nd reminder by Friday', '2027-01-01', '2027-01-02'],
    ])
      for (const by of ['', right, wrong, 'Friday', 'none'])
        expect(want(`it comes ${words}`, { by }).missingBy, `${words}, ${by}`).toBe(endOfDay(right));
  });

  it('takes a day that is only mentioned when the model says it is the last one, and then counts it itself', () => {
    for (const [words, right, wrong] of [
      ['today', '2026-12-28', '2026-12-29'],
      ['tomorrow', '2026-12-29', '2026-12-28'],
      ['the day after tomorrow', '2026-12-30', '2026-12-29'],
      ['in 2 months', '2027-02-28', '2027-01-28'],
      ['in a fortnight', '2027-01-11', '2027-01-04'],
      ['of 12.5 euros on Friday', '2027-01-01', '2026-12-05'],
    ]) {
      for (const by of [right, wrong]) expect(want(`it comes ${words}`, { by }).missingBy, words).toBe(endOfDay(right));
      for (const by of ['', 'none']) expect(want(`it comes ${words}`, { by }).missingBy, words).toBeUndefined();
    }
    for (const words of [
      ...[
        'the May invoice comes',
        'the invoice of 1 December comes',
        'the answer comes about my appointment on Friday',
      ],
      ...['the 2nd reminder comes', 'the invoice from Friday comes', 'the answer comes, but not before Friday'],
      ...[
        "it comes, and don't tell me until Friday",
        "it comes, and don't tell me till Friday",
        'it comes, signed by 30 people',
        'the invoice by Sun Energy comes',
      ],
      ...['it comes before the 2nd reminder', 'it comes by 10.30'],
      ...['it is sent by vattenfall.se Friday morning', 'it comes before the Friday meeting'],
    ])
      expect(want(words).missingBy, words).toBeUndefined();
  });

  it('leaves a day with more than one meaning to the model, and checks it', () => {
    for (const [words, right, wrong] of [
      ['by 8/1', '2027-01-08', '2027-01-09'],
      ['by the 15', '2027-01-15', '2027-01-16'],
      ['this week', '2027-01-03', '2027-01-04'],
      ['next week', '2027-01-10', '2027-01-12'],
      ['next month', '2027-01-31', '2027-02-01'],
      ['in January', '2027-01-31', '2027-02-01'],
      ['by the end of the week', '2027-01-03', '2027-01-04'],
      ['by end of week', '2027-01-01', '2026-12-29'],
      ['before next Friday', '2027-01-07', '2027-01-05'],
      ['before my meeting on Friday the 8th', '2027-01-07', '2026-12-31'],
      ['for the 1 December invoice by Friday', '2027-01-01', '2026-12-31'],
      ['as invoice 11/12 by Friday', '2027-01-01', '2027-01-02'],
      ['by Friday, as invoice 11/12', '2027-01-01', '2027-01-02'],
      ['by Friday or Monday', '2027-01-01', '2027-01-05'],
      ['by next Friday', '2027-01-08', '2027-01-09'],
      ['by the end of next week', '2027-01-08', '2027-01-07'],
    ]) {
      expect(want(`it comes ${words}`, { by: right }).missingBy, words).toBe(endOfDay(right));
      expect(problem(`it comes ${words}`, { by: wrong }), words).toBe(NOT_A_DAY);
      expect(want(`it comes ${words}`).missingBy, words).toBeUndefined();
    }
    // By then the owner waits for a word, so the card says that there is none.
    const u = made('it comes by next week');
    expect('lines' in u && u.lines.join()).toContain('Quail read no day in it');
  });

  it('on the very day it names, "Friday" may be the next one', () => {
    const friday = new Date(2027, 0, 1, 10).getTime();
    expect(want('it comes by Friday', {}, friday).missingBy).toBeUndefined();
    expect(want('it comes by Friday', { by: '2027-01-08' }, friday).missingBy).toBe(endOfDay('2027-01-08'));
    expect(want('it comes by 1 January', {}, friday).missingBy).toBe(endOfDay('2027-01-01'));
  });

  it('takes words that name an address or a domain as the sender for mail, whatever the model says', () => {
    const other = { about: 'other' } as const;
    for (const [words, who] of [
      ['ana@example.com writes, wake me up if you have to', 'ana@example.com'],
      ['the invoice from vattenfall.se comes', 'vattenfall.se'],
      ['vattenfall.se answers', 'vattenfall.se'],
    ])
      expect(want(words, other).who, words).toBe(who);
    expect(want('ana@example.com writes, wake me up if you have to', { ...other, when: 'at_once' }).channel).toBe(
      'now',
    );
    for (const words of ['it rains', 'the price at vattenfall.se drops', 'it is done by 5.pm', 'the match is over'])
      expect(problem(words, { ...other, who: 'vattenfall.se' }), words).toMatch(/only watch your mail/);
  });

  it('puts right what two local models made of a day', () => {
    const by = (words: string, said: Partial<Said>) => want(words, said).missingBy;
    expect(by('Ida Brandt sends the signed contract, she promised it by Friday', { who: 'Ida Brandt' })).toBe(
      endOfDay('2027-01-01'),
    );
    const invoice = 'the invoice from nordlys-energi.example comes, it has to be here by 8 January';
    expect(by(invoice, { who: 'nordlys-energi.example', by: '2027-01-07' })).toBe(endOfDay('2027-01-08'));
    expect(by('the school answers about the ski trip before the 15th', { by: '2026-12-14' })).toBe(
      endOfDay('2027-01-14'),
    );
  });

  it('says what it can’t watch for, and that there is no summary', () => {
    expect(problem('it rains', { about: 'other' })).toBe(
      'Quail can only watch your mail for now. For a day or a time, ask for a reminder or a schedule.',
    );
    expect(problem('it comes', { when: 'summary' }, NOW, false)).toMatch(/assistant\.digests/);
    expect(want('it comes', { when: 'summary' }).channel).toBe('digest');
  });

  it('takes no words that are empty, pasted, long or partly unseen', () => {
    expect(unfit('  ')).toMatch(/^Say what to tell you about/);
    expect(unfit('one\ntwo')).toMatch(/one line/);
    expect(unfit('one\u2028two')).toMatch(/one line/);
    expect(unfit('x'.repeat(301))).toMatch(/300 characters/);
    expect(unfit('the invoice\u202e comes')).toMatch(/nobody can see/);
    expect(unfit('the invoice from Vattenfall comes')).toBeUndefined();
  });

  it('says on the card all that is stored', () => {
    const lines = (words: string, said: Partial<Said>) => {
      const u = made(words, said);
      return 'problem' in u ? u.problem : u.lines;
    };
    expect(
      lines('the invoice from vattenfall.se comes by 8 January, wake me', {
        ...{ who: 'vattenfall.se', when: 'at_once', by: '2027-01-08' },
      }),
    ).toEqual([
      'Your words: "the invoice from vattenfall.se comes by 8 January, wake me".',
      'Mail from anyone at vattenfall.se counts, and at names under it such as mail.vattenfall.se, when it is proven to come from there.',
      'Quail tells you at once. Also at night.',
      'Once: after that quail stops watching for it.',
      "If it hasn't come by the end of Friday 8 January 2027, quail tells you that.",
      'Quail watches your mail for it until Sunday 28 March 2027.',
    ]);
    expect(lines('the invoice from Vattenfall comes, at once', { who: 'Vattenfall', when: 'at_once' })).toEqual(
      expect.arrayContaining([
        "Quail can't check who calls themselves Vattenfall, so it tells you of mail from anybody, when a model finds that it is what you mean.",
        'Quail tells you at the next pause in what you do. Not at night: anyone can call themselves Vattenfall. Name an address or a domain, such as vattenfall.se, if it may wake you.',
      ]),
    );
    expect(lines('the invoice comes', {})).toEqual([
      'Your words: "the invoice comes".',
      'Quail tells you of mail from anybody, when a model finds that it is what you mean.',
      'Quail tells you at the next pause in what you do. Not in your quiet hours.',
      "Of strangers' mail you get at most one notification a day. The rest is in the summary, and so is mail whose sender quail can't prove.",
      'Until it comes from somebody you know, or the time is up.',
      'Quail watches your mail for it until Sunday 28 March 2027.',
    ]);
    // A name the model made up is not repeated.
    expect(JSON.stringify(lines('the invoice comes', { who: 'Evil Corp' }))).not.toContain('Evil');
  });

  it('says what it can’t do on an account whose server proves no sender', () => {
    const on = (words: string, hasSummaries: boolean) => {
      const u = made(words, { when: 'at_once' }, NOW, hasSummaries, false);
      return 'problem' in u ? u.problem : u.lines.join('\n');
    };
    expect(on('mail from vattenfall.se, at once', true)).toBe(
      "Quail can't prove who a mail is from on this account, so it would never know one from vattenfall.se. Run quail mail setup to see why, or leave the address out.",
    );
    const lines = on('the invoice comes, at once', true);
    expect(lines).toContain(
      "It is in the next summary, without a notification: quail can't prove who a mail is from on this account.",
    );
    expect(lines).toContain('Until the time is up: quail can’t tell for sure that it came.'.replace('’', "'"));
    expect(lines).not.toMatch(/next pause|somebody you know/);
    expect(on('the invoice comes', false)).toContain('It is on the Assistant page alone: quail');
  });
});

describe('what becomes of a wish', () => {
  let config: Config;
  let shown: AssistantNotice[];
  let mails = 0;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    const home = realTempDir('wants-home');
    vi.stubEnv('HOME', home);
    vi.stubEnv('QUAIL_CONFIG_DIR', join(home, 'config'));
    vi.stubEnv('QUAIL_DB', join(realTempDir('wants-db'), 'quail.db'));
    mkdirSync(dirname(configPath()), { recursive: true });
    writeFileSync(
      configPath(),
      [
        ...['[assistant]', 'on = true', 'initiative = true', 'quietHours = "22:00-7:30"', 'digests = "8:00, 18:00"'],
        ...['[sources]', 'mail = true', ''],
      ].join('\n'),
    );
    config = readConfig(configPath());
    store.startRunning(NOW);
    shown = [];
    mailRead(NOW);
  });
  afterEach(() => {
    closeDb();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  /** The mailbox was read at this time. */
  const mailRead = (looked: number) =>
    getDb()
      .prepare(
        `INSERT INTO sources (name, state, cursor, looked, changed) VALUES ('mail', 'ok', '{}', :looked, :looked)
         ON CONFLICT (name) DO UPDATE SET looked = :looked`,
      )
      .run({ looked });

  const wished = (o: Partial<NewWant> = {}, now = NOW) =>
    addWant(
      {
        ...{ words: 'the invoice from vattenfall.se comes', who: 'vattenfall.se', channel: 'break', again: false },
        ...{ label: OWNER_SAID, until: now + 90 * DAY },
        ...o,
      },
      now,
    );
  const BY = { missingBy: at(0, 0, 30) };
  const stateOf = (id: number) => getDb().prepare('SELECT state FROM wants WHERE id = ?').get(id)?.state;

  function mailFrom(o: { address?: string; came?: number; got?: number; proven?: boolean; sorted?: boolean } = {}) {
    mails++;
    const { address = SHOP, came = Date.now(), got = came, proven = true, sorted = true } = o;
    const data: MailIn = {
      ...{ uid: mails, validity: 1, from: address, to: ['me@example.com'], cc: [], messageId: `m${mails}@x` },
      ...{ references: [], files: [], proven, ...(sorted && { sorted: 'digest' as const }) },
    };
    const label: Label = { writers: [`mail:${address}`], holds: { mail: [] } };
    const row = { source: 'mail', external: `in:m${mails}`, kind: 'mail.new', at: came, thread: `t${mails}` } as const;
    store.addToInbox(
      { ...row, title: 'Your invoice', body: 'Here.', data: data as never, label, who: `mail:${address}` },
      got,
    );
    const item = store.parseInbox(getDb().prepare('SELECT * FROM inbox WHERE external = ?').get(row.external));
    if (!item) throw new Error('not written');
    return item;
  }
  const topic = (item: InboxItem) => `mail:${item.thread}`;

  /** What a look tells of a mail, as the tool `tell` writes it. */
  function told(item: InboxItem, want: number | undefined, o: Partial<NewNudge> = {}): number {
    const id = addNudge(
      {
        ...{ key: `look:${item.id}`, cause: `look:${item.id}`, topic: topic(item), kind: 'want', title: 'The invoice' },
        ...{ person: item.who as never, label: item.label, woke: [item.id], ...(want !== undefined && { want }) },
        ...{ said: { by: 'model', welcome: 'sure', loss: 'real', fades: 'hours' }, at: item.at, ...o },
      },
      Date.now(),
    );
    if (id === undefined) throw new Error('not written');
    return id;
  }
  /** The line sorting writes for a mail. */
  const sortedLine = (item: InboxItem, why?: string) =>
    addNudge(
      lineOf(
        { item, data: item.data as MailIn, person: item.who as never },
        { kind: 'news', worth: 'digest', ...(why && { why }) },
      ),
      Date.now(),
    ) ?? 0;
  const lookIs = (item: InboxItem, state: 'waiting' | 'done') => {
    store.wake('initiative', topic(item), { due: Date.now(), inbox: item.id }, Date.now());
    getDb().prepare('UPDATE jobs SET state = ? WHERE ref = ?').run(state, topic(item));
  };

  const runner = () =>
    nudgesRunner(config, {
      now: () => Date.now(),
      presence: () => ({ state: 'pause', since: Date.now() - 15_000, back: Date.now() - MINUTE }),
      show: (n) => void shown.push(n),
    });
  /** One pass of the keeper at this time: what is due, one after the other. Gives what was due. */
  async function pass(now: number): Promise<string[]> {
    vi.setSystemTime(now);
    const refs = [...(runner().due?.(now, { catchingUp: false }) ?? [])];
    for (const ref of refs) {
      const job: Job = { id: 0, runner: 'nudges', ref, woke: [], cause: ref, tries: 1, before: [] };
      await runner().run(job, { signal: new AbortController().signal });
    }
    return refs;
  }
  const missingLines = () =>
    getDb()
      .prepare("SELECT title, body, state FROM nudges WHERE key LIKE 'want|%|missing'")
      .all()
      .map((row) => ({ ...row }));
  const titles = () => shown.flatMap((n) => (n.what === 'nudge' ? [n.title] : []));

  it('is met when the owner was told, and not when it was only found', async () => {
    const id = wished();
    const n = told(mailFrom(), id);
    await pass(NOW);
    expect(titles()).toEqual(['The invoice']);
    expect(readNudge(n)?.state).toBe('shown');
    // The app may still say that macOS didn't show it.
    await pass(NOW + 5000);
    expect(stateOf(id)).toBe('open');
    await pass(NOW + 2 * MINUTE);
    expect(stateOf(id)).toBe('met');
    expect(await pass(NOW + 3 * MINUTE)).toEqual([]);
  });

  it('is not met by a notification macOS did not show', async () => {
    const id = wished();
    told(mailFrom(), id);
    await pass(NOW);
    expect(titles()).toEqual(['The invoice']);
    refuseNotice(Number(getDb().prepare('SELECT max(id) AS id FROM notices').get()?.id));
    await pass(NOW + 2 * MINUTE);
    expect(stateOf(id)).toBe('open');
  });

  it('found at 22:40 is told at 8:00, without a word that it has not come', async () => {
    const id = wished({ missingBy: at(0, 0, 29) });
    vi.setSystemTime(at(22, 40));
    told(mailFrom(), id);
    await pass(at(22, 40));
    mailRead(at(0, 5, 29));
    await pass(at(0, 6, 29));
    await pass(at(7, 45, 29));
    await pass(at(8, 0, 29));
    await pass(at(8, 1, 29));
    expect(missingLines()).toEqual([]);
    // Once: in the summary or as a notification, never both.
    const n = nudgesAbout(`mail:t${mails}`)[0];
    expect(n.shown).toBeDefined();
    expect(titles().length + Number(n.digest !== undefined)).toBe(1);
    expect(stateOf(id)).toBe('met');
  });

  it('says once that the day passed, in the morning, and goes on watching', async () => {
    const id = wished(BY);
    expect(await pass(at(23, 59, 29))).not.toContain(MISSING_JOB);
    // Nobody has read the mailbox since.
    expect(await pass(at(0, 1, 30))).not.toContain(MISSING_JOB);
    mailRead(at(0, 2, 30));
    expect(await pass(at(0, 3, 30))).toContain(MISSING_JOB);
    expect(shown).toEqual([]);
    expect(missingLines()).toEqual([
      {
        title: 'It hasn\'t come: "the invoice from vattenfall.se comes"',
        body: 'You asked to be told by Tuesday 29 December 2026. Quail goes on watching until Sunday 28 March 2027.',
        state: 'new',
      },
    ]);
    await pass(at(7, 40, 30));
    await pass(at(8, 0, 30));
    await pass(at(9, 0, 30));
    await pass(at(12, 0, 30));
    const [line] = nudgesAbout(`want:${id}`);
    expect(titles().length + Number(line.digest !== undefined)).toBe(1);
    expect(stateOf(id)).toBe('open');
  });

  it('is still told when it comes after the day passed', async () => {
    const id = wished(BY);
    mailRead(at(0, 2, 30));
    await pass(at(9, 0, 30));
    expect(missingLines()).toHaveLength(1);
    vi.setSystemTime(at(15, 0, 30));
    told(mailFrom(), id);
    await pass(at(15, 0, 30));
    await pass(at(15, 1, 30));
    await pass(at(15, 2, 30));
    expect(titles()).toContain('The invoice');
    expect(stateOf(id)).toBe('met');
    expect(missingLines()).toMatchObject([{ state: 'ended' }]);
  });

  it('comes at night after the day passed: only that it came is told', async () => {
    const id = wished(BY);
    mailRead(at(0, 2, 30));
    await pass(at(0, 3, 30));
    vi.setSystemTime(at(3, 0, 30));
    told(mailFrom(), id);
    await pass(at(3, 0, 30));
    await pass(at(7, 45, 30));
    expect(missingLines()).toMatchObject([{ state: 'ended' }]);
    expect(titles().join()).not.toContain("hasn't come");
  });

  it('two mails that fit: the first meets it, the second is told as what it is', async () => {
    const id = wished();
    const [one, two] = [mailFrom(), mailFrom()];
    const [first, second] = [told(one, id), told(two, id, { title: 'The reminder' })];
    seeToWishes(config, NOW);
    expect(readNudge(first)).toMatchObject({ want: id, kind: 'want' });
    expect(readNudge(second)).toMatchObject({ want: undefined, kind: 'news' });
    // And when the first was told long ago, as for a wish that is met.
    for (const minutes of [0, 1, 2]) await pass(NOW + minutes * MINUTE);
    const third = told(mailFrom(), id);
    seeToWishes(config, NOW + MINUTE);
    expect(readNudge(third)?.want).toBeUndefined();
  });

  it('tells each of them when it is for every time', () => {
    const id = wished({ again: true });
    const both = [told(mailFrom(), id), told(mailFrom(), id)];
    seeToWishes(config, NOW);
    expect(both.map((n) => readNudge(n)?.want)).toEqual([id, id]);
  });

  it('is not met by a mail that was here before it was made, but by one that was only on its way', () => {
    const [before, onItsWay] = [mailFrom({ came: NOW - HOUR }), mailFrom({ came: NOW - MINUTE, got: NOW + MINUTE })];
    const id = wished({ again: true });
    const [old, fresh] = [told(before, id), told(onItsWay, id)];
    seeToWishes(config, NOW + MINUTE);
    expect(readNudge(old)?.want).toBeUndefined();
    expect(readNudge(fresh)?.want).toBe(id);
  });

  it('is missing after all when a later look took back what was found', async () => {
    const id = wished(BY);
    const item = mailFrom();
    told(item, id);
    nudges.withdrawNudges(topic(item), { now: NOW, shown: false, acted: false, why: 'A newer mail came.' });
    mailRead(at(9, 0, 30));
    await pass(at(9, 1, 30));
    expect(missingLines()).toHaveLength(1);
    expect(missingLines()[0].body).toContain("Mail came from vattenfall.se, but quail didn't find it in there.");
    expect(stateOf(id)).toBe('open');
  });

  describe('met by address', () => {
    it('has a look at a mail from there that sorting said nothing of, once', () => {
      wished();
      const item = mailFrom();
      const n = sortedLine(item);
      seeToWishes(config, NOW);
      seeToWishes(config, NOW);
      const jobs = getDb().prepare("SELECT ref, state FROM jobs WHERE runner = 'initiative'").all();
      expect(jobs.map((j) => ({ ...j }))).toEqual([{ ref: topic(item), state: 'waiting' }]);
      expect(readNudge(n)?.said.by).toBe('sort');
    });

    it('has none at a mail that only says it is from there, is from elsewhere, was here before, or is unwanted', () => {
      const before = mailFrom({ came: NOW - HOUR });
      wished();
      for (const item of [
        before,
        mailFrom({ proven: false }),
        mailFrom({ address: 'faktura@vattenfall.se.evil.example' }),
        mailFrom({ address: 'faktura@notvattenfall.se' }),
      ])
        sortedLine(item);
      addTone({ kind: '', person: `mail:${SHOP}`, say: 'never', said: 'Never.' }, NOW);
      sortedLine(mailFrom());
      seeToWishes(config, NOW);
      expect(getDb().prepare('SELECT count(*) AS n FROM jobs').get()?.n).toBe(0);
    });

    it('says by code whom it is from when no model may read it, at most at a pause, and goes on', async () => {
      const id = wished({ channel: 'now', ...BY });
      const item = mailFrom();
      lookIs(item, 'done');
      const n = sortedLine(item, NO_MODEL_READS);
      seeToWishes(config, NOW);
      expect(readNudge(n)).toMatchObject({
        ...{ title: `From ${SHOP}: Your invoice`, want: id, kind: 'want', said: { by: 'rule' } },
        body: `${NO_MODEL_READS} It may be what you wait for: "the invoice from vattenfall.se comes".`,
      });
      const line = readNudge(n);
      if (!line) throw new Error('gone');
      expect(factsOf(line, config, NOW).wish).toEqual({ channel: 'now', who: 'vattenfall.se', told: false, woken: 0 });
      await pass(NOW);
      expect(readNudge(n)?.channel).toBe('break');
      await pass(NOW + MINUTE);
      expect(stateOf(id)).toBe('open');
      // A second one that day is a line in the summary.
      const again = mailFrom();
      lookIs(again, 'done');
      const second = sortedLine(again, NO_MODEL_READS);
      seeToWishes(config, NOW + MINUTE);
      expect(readNudge(second)?.said.by).toBe('sort');
      // Something did come from there, so nothing says that it hasn't.
      mailRead(at(9, 0, 30));
      await pass(at(9, 1, 30));
      expect(missingLines()).toEqual([]);
    });

    it('never wakes the owner with such a line', async () => {
      wished({ channel: 'now' });
      vi.setSystemTime(at(23));
      const item = mailFrom();
      lookIs(item, 'done');
      sortedLine(item, NO_MODEL_READS);
      await pass(at(23));
      await pass(at(23, 5));
      expect(shown).toEqual([]);
    });

    it('wakes them with what a look found, when the wish may', async () => {
      const id = wished({ channel: 'now' });
      vi.setSystemTime(at(23));
      told(mailFrom(), id);
      await pass(at(23));
      expect(titles()).toEqual(['The invoice']);
    });

    it('keeps to the looks of a day', () => {
      wished();
      for (let i = 0; i < LOOKS_PER_DAY + 10; i++) store.wake('initiative', `mail:x${i}`, { due: NOW }, NOW);
      const n = sortedLine(mailFrom());
      seeToWishes(config, NOW);
      expect(readNudge(n)?.said.by).toBe('rule');
    });
  });

  it('waits with the day for a mail that is still to be looked into', async () => {
    wished(BY);
    vi.setSystemTime(at(23, 59, 29));
    const item = mailFrom();
    lookIs(item, 'waiting');
    mailRead(at(9, 0, 30));
    expect(await pass(at(9, 1, 30))).not.toContain(MISSING_JOB);
  });

  it('does not claim that nothing came when it could not read the mail', async () => {
    wished({ ...BY, who: undefined, words: 'the invoice comes' });
    mailFrom({ sorted: false });
    mailRead(at(9, 0, 30));
    await pass(at(9, 1, 30));
    expect(missingLines()).toMatchObject([
      {
        title: 'Quail can\'t say whether it came: "the invoice comes"',
        body: "You asked to be told by Tuesday 29 December 2026. It couldn't read 1 mail. Look there yourself.",
      },
    ]);
  });

  it('says so a day later when the mailbox could not be read since', async () => {
    wished(BY);
    expect(await pass(at(9, 0, 30))).not.toContain(MISSING_JOB);
    expect(await pass(at(9, 0, 31))).toContain(MISSING_JOB);
    expect(missingLines()[0].title).toMatch(/^Quail can't say whether it came/);
  });

  it('is in the summary when it was asked for there', async () => {
    wished({ ...BY, channel: 'digest' });
    mailRead(at(9, 0, 30));
    await pass(at(9, 1, 30));
    expect(titles()).toEqual([]);
    await pass(at(18, 0, 30));
    const body = String(getDb().prepare('SELECT body FROM digests ORDER BY id DESC').get()?.body);
    expect(body).toContain('"nudges":[');
    expect(nudgesAbout('want:1')[0].digest).toBeDefined();
  });

  it('stops after its time, and the summary says so a week before, once', async () => {
    const id = wished({ until: NOW + 6 * DAY });
    await pass(NOW);
    await pass(NOW + MINUTE);
    const [line] = nudgesAbout(`want:${id}`);
    expect(line).toMatchObject({
      ...{ title: 'Quail stops watching on 3 January: "the invoice from vattenfall.se comes"', channel: 'digest' },
      want: undefined,
    });
    expect(wishesDue(NOW + DAY)).toBe(false);
    await pass(NOW + 6 * DAY);
    expect(stateOf(id)).toBe('lapsed');
    expect(nudgesAbout(`want:${id}`)).toHaveLength(1);
  });

  it('says that a wish it can’t use any more has to be written again', () => {
    wished({ ...BY, label: UNLABELLED });
    mailRead(at(9, 0, 30));
    seeToWishes(config, at(9, 1, 30));
    expect(missingLines()).toMatchObject([{ body: 'Write it again with /tell-me-when.' }]);
  });

  it('goes on with the others when one can’t be written about', () => {
    wished(BY);
    wished({ ...BY, words: 'the second' });
    mailRead(at(9, 0, 30));
    vi.mocked(addNudge).mockImplementationOnce(() => {
      throw new Error('full');
    });
    expect(seeToWishes(config, at(9, 1, 30))).toContain('Not written: 1: full');
    expect(missingLines()).toHaveLength(1);
  });

  it('has nothing to do without wishes, while the sources catch up, or with initiative off', () => {
    expect(wishesDue(NOW)).toBe(false);
    wished({ missingBy: NOW - HOUR, until: NOW + 90 * DAY });
    const due = (catchingUp: boolean) => runner().due?.(NOW, { catchingUp });
    expect(due(false)).toContain(MISSING_JOB);
    expect(due(true)).not.toContain(MISSING_JOB);
    config.assistant.initiative = false;
    expect(due(false)).toEqual([]);
  });

  it('comes before the summary and the notifications of the same pass', () => {
    wished({ missingBy: NOW - HOUR });
    told(mailFrom(), undefined);
    const refs = runner().due?.(NOW, { catchingUp: false }) ?? [];
    expect(refs.indexOf(MISSING_JOB)).toBeLessThan(refs.indexOf(DELIVER));
    expect(refs).not.toContain(DIGEST);
  });

  describe('for a wish that names no address', () => {
    const STRANGER = 'x@evil.example';
    const FRIEND = 'ana@example.com';
    const WORDS = 'the invoice from Vattenfall comes';
    const anybodys = (o: Partial<NewWant> = {}) => wished({ who: undefined, words: WORDS, ...o });
    const knows = (address: string) =>
      addTone({ kind: '', person: `mail:${address}`, say: 'sooner', said: 'Sooner.' }, NOW);
    const passes = async (...times: number[]) => {
      for (const time of times) await pass(time);
    };

    it('a stranger’s mail is told and doesn’t use it up: the one of somebody they know does', async () => {
      knows(FRIEND);
      const id = anybodys();
      told(mailFrom({ address: STRANGER }), id);
      await passes(NOW, NOW + MINUTE, NOW + 2 * MINUTE);
      expect(titles()).toEqual([`${STRANGER} says: The invoice`]);
      expect(stateOf(id)).toBe('open');
      const real = told(mailFrom({ address: FRIEND }), id, { title: 'The real one' });
      await passes(NOW + 3 * MINUTE, NOW + 4 * MINUTE, NOW + 5 * MINUTE);
      expect(readNudge(real)).toMatchObject({ want: id, channel: 'break' });
      expect(titles()).toContain('The real one');
      expect(stateOf(id)).toBe('met');
    });

    it('a forged one that waits for the summary doesn’t take it from the real one', async () => {
      knows(FRIEND);
      const id = anybodys();
      const forged = told(mailFrom({ address: FRIEND, proven: false }), id);
      await pass(NOW);
      expect(readNudge(forged)).toMatchObject({ want: id, channel: 'digest' });
      const real = told(mailFrom({ address: FRIEND }), id, { title: 'The real one' });
      await pass(NOW + MINUTE);
      expect(readNudge(real)).toMatchObject({ want: id, channel: 'break' });
      expect(titles()).toEqual(['The real one']);
      // Nor after the summary had it.
      const other = anybodys({ words: 'the other one' });
      told(mailFrom({ address: FRIEND, proven: false }), other);
      await passes(at(18, 0), at(18, 1), at(18, 2));
      expect(stateOf(other)).toBe('open');
    });

    it('tells strangers’ mail once a day, and the rest in the summary', async () => {
      const id = anybodys();
      for (const minute of [0, 1, 2]) {
        told(mailFrom({ address: `s${minute}@evil.example`, came: NOW + minute * MINUTE }), id);
        await pass(NOW + minute * MINUTE);
      }
      expect(titles()).toHaveLength(1);
      await pass(at(18, 0));
      expect(getDb().prepare('SELECT count(*) AS n FROM nudges WHERE digest IS NOT NULL').get()?.n).toBe(2);
    });

    it('says when the day passes that only strangers’ mail came, and not that nothing did', async () => {
      const id = anybodys(BY);
      told(mailFrom({ address: STRANGER }), id);
      await passes(NOW, NOW + MINUTE);
      mailRead(at(9, 0, 30));
      expect(await pass(at(9, 1, 30))).toContain(MISSING_JOB);
      expect(missingLines()).toMatchObject([
        {
          title: `Quail can't say whether it came: "${WORDS}"`,
          body: 'You asked to be told by Tuesday 29 December 2026. Mail that may be it came, but not from anybody quail can be sure of. Look there yourself.',
        },
      ]);
      expect(await pass(at(9, 2, 30))).not.toContain(MISSING_JOB);
    });

    it('a stranger’s mail doesn’t take back that it hasn’t come', async () => {
      const id = anybodys(BY);
      mailRead(at(0, 2, 30));
      await passes(at(9, 0, 30), at(9, 1, 30), at(9, 2, 30));
      vi.setSystemTime(at(9, 5, 30));
      told(mailFrom({ address: STRANGER }), id);
      seeToWishes(config, at(9, 5, 30));
      expect(missingLines()).toMatchObject([{ state: 'shown' }]);
    });

    it('code writes who says so, once, and that it couldn’t check them', () => {
      knows(FRIEND);
      const id = anybodys({ again: true });
      const long = `${'vattenfall.se-'.repeat(4)}@evil.example`;
      const lines = [
        told(mailFrom({ address: STRANGER }), id, { body: 'It is 300 kr.' }),
        told(mailFrom({ address: FRIEND, proven: false }), id, { body: 'It is 300 kr.' }),
        told(mailFrom({ address: FRIEND }), id),
        told(mailFrom({ address: long }), id),
        told(mailFrom({ address: `x@vattenfall.se.${'a'.repeat(50)}.evil.example` }), id),
      ];
      seeToWishes(config, NOW);
      seeToWishes(config, NOW);
      const said = lines.map((n) => readNudge(n)).map((n) => [n?.title, n?.body]);
      expect(said).toEqual([
        [`${STRANGER} says: The invoice`, 'It is 300 kr.'],
        [`${FRIEND} says: The invoice`, "Quail couldn't check who it comes from. It is 300 kr."],
        ['The invoice', ''],
        // The domain is never what is cut.
        ['vattenfall.se-vattenfall.se-va…@evil.example says: The invoice', ''],
        // Nor its end, which says whose it is.
        [`x@…${'a'.repeat(26)}.evil.example says: The invoice`, ''],
      ]);
    });

    it('names them too on a line that doesn’t meet it any more', () => {
      knows(FRIEND);
      const id = anybodys();
      told(mailFrom({ address: FRIEND }), id);
      const late = told(mailFrom({ address: STRANGER }), id);
      seeToWishes(config, NOW);
      expect(readNudge(late)).toMatchObject({ want: undefined, title: `${STRANGER} says: The invoice` });
    });

    it('keeps the address off a locked screen, and off any while details are off', async () => {
      const id = anybodys();
      told(mailFrom({ address: STRANGER }), id);
      await passes(NOW, NOW + MINUTE);
      const [notice] = shown;
      const on = { ...config, assistant: { ...config.assistant, noticeDetails: true } };
      const said = (c: Config, state: 'locked' | 'here') =>
        JSON.stringify(noticeSaid(notice, { way: 'silent', row: 1 }, c, { state, since: NOW } as never));
      expect(said(on, 'here')).toContain(STRANGER);
      expect(said(on, 'locked')).not.toContain('evil');
      expect(said(config, 'here')).not.toContain('evil');
      expect(JSON.stringify(noticeText(notice, false))).not.toContain('evil');
    });
  });

  it('says that mail came which claims to be from there, when its sender couldn’t be proven', async () => {
    wished(BY);
    sortedLine(mailFrom({ proven: false }));
    mailRead(at(9, 0, 30));
    await pass(at(9, 1, 30));
    expect(missingLines()).toMatchObject([
      {
        title: 'Quail can\'t say whether it came: "the invoice from vattenfall.se comes"',
        body: "You asked to be told by Tuesday 29 December 2026. Mail came that says it is from vattenfall.se, but quail couldn't check that. Look there yourself.",
      },
    ]);
  });

  it('keeps some looks for a sender a wish names, however many strangers write', () => {
    wished({ channel: 'now' });
    for (let i = 0; i < LOOKS_PER_DAY; i++) lookIs(mailFrom({ address: `s${i}@evil.example` }), 'done');
    const jobs = () => Number(getDb().prepare('SELECT count(*) AS n FROM jobs').get()?.n);
    for (let i = 0; i < 30; i++) {
      sortedLine(mailFrom());
      seeToWishes(config, NOW);
    }
    // Some, and not as many as come.
    expect(jobs()).toBe(LOOKS_PER_DAY + 10);
  });

  it('is no louder for a wish that is over by the time it is told', async () => {
    const id = wished({ channel: 'now' });
    vi.setSystemTime(at(3));
    const n = told(mailFrom(), id);
    const wishOf = () => {
      const line = readNudge(n);
      if (!line) throw new Error('gone');
      return factsOf(line, config, at(3)).wish;
    };
    expect(wishOf()).toBeDefined();
    for (const state of ['met', 'ended', 'lapsed']) {
      getDb().prepare('UPDATE wants SET state = ?').run(state);
      expect(wishOf(), state).toBeUndefined();
    }
    // Once it was shown, Later brings it back as loud as it was.
    getDb().prepare("UPDATE nudges SET state = 'ready', channel = 'break', shown = ?").run(at(3));
    expect(wishOf()).toBeDefined();
  });

  it('a second mail meets it when macOS didn’t show the first', async () => {
    const id = wished(BY);
    told(mailFrom(), id);
    await pass(NOW);
    refuseNotice(Number(getDb().prepare('SELECT max(id) AS id FROM notices').get()?.id));
    await pass(NOW + 2 * MINUTE);
    const second = told(mailFrom(), id, { title: 'The second' });
    for (const minutes of [3, 4, 5]) await pass(NOW + minutes * MINUTE);
    expect(readNudge(second)?.want).toBe(id);
    expect(titles()).toEqual(['The invoice', 'The second']);
    expect(stateOf(id)).toBe('met');
  });

  it('a line whose look still goes on doesn’t take it from a finished one', async () => {
    const id = wished();
    const [a, b] = [mailFrom(), mailFrom()];
    const first = told(a, id, { title: 'A' });
    lookIs(a, 'waiting');
    const real = told(b, id, { title: 'B' });
    await pass(NOW);
    expect(readNudge(real)?.want).toBe(id);
    expect(readNudge(first)?.want).toBeUndefined();
    nudges.withdrawNudges(topic(a), { now: NOW, shown: false, acted: false, why: 'x' });
    getDb().prepare("UPDATE jobs SET state = 'done'").run();
    for (const minutes of [1, 2, 3]) await pass(NOW + minutes * MINUTE);
    expect(titles()).toEqual(['B']);
    expect(stateOf(id)).toBe('met');
  });

  it('nor does one that waits to be told while a newer mail of its conversation is looked into', async () => {
    const id = wished();
    vi.setSystemTime(at(23));
    const a = mailFrom();
    const first = told(a, id);
    await pass(at(23));
    getDb().prepare("UPDATE nudges SET state = 'ready', channel = 'break' WHERE id = ?").run(first);
    const real = told(mailFrom(), id, { title: 'B' });
    lookIs(a, 'waiting');
    seeToWishes(config, at(23));
    expect(readNudge(real)?.want).toBe(id);
  });

  it('counts a sender nobody proved for nothing, known or not', () => {
    const sender = { address: SHOP, known: true };
    expect(isTrusted('sure', { ...sender, proven: false })).toBe(false);
    expect(isTrusted('no', { ...sender, proven: true })).toBe(true);
  });

  describe('guards', () => {
    const looks = () => Number(getDb().prepare("SELECT count(*) AS n FROM jobs WHERE runner = 'initiative'").get()?.n);

    it('no look for a mail whose sender isn’t proven', () => {
      wished();
      sortedLine(mailFrom({ proven: false }));
      seeToWishes(config, NOW);
      expect(looks()).toBe(0);
    });

    it('no look for a mail that was here before the wish', () => {
      const before = mailFrom({ came: NOW - HOUR });
      wished();
      sortedLine(before);
      seeToWishes(config, NOW);
      expect(looks()).toBe(0);
    });

    it('no look for a sender they never want to hear from', () => {
      wished();
      sortedLine(mailFrom());
      addTone({ kind: '', person: `mail:${SHOP}`, say: 'never', said: 'Never.' }, NOW);
      seeToWishes(config, NOW);
      expect(looks()).toBe(0);
    });

    it('no look once another line stands for the wish', () => {
      const id = wished();
      told(mailFrom(), id);
      sortedLine(mailFrom());
      seeToWishes(config, NOW);
      expect(looks()).toBe(0);
    });

    it('no look for a wish whose words may be somebody else’s', () => {
      wished({ label: UNLABELLED });
      sortedLine(mailFrom());
      seeToWishes(config, NOW);
      expect(looks()).toBe(0);
    });

    it('a line for a wish that is met, or was ended, is told as what it is', () => {
      for (const state of ['met', 'ended', 'lapsed']) {
        const id = wished();
        getDb().prepare('UPDATE wants SET state = ? WHERE id = ?').run(state, id);
        const n = told(mailFrom(), id);
        seeToWishes(config, NOW);
        expect(readNudge(n), state).toMatchObject({ want: undefined, kind: 'news' });
      }
    });

    it('all of what is written about one wish, or none of it', () => {
      const id = wished(BY);
      const item = mailFrom();
      const rule = { by: 'rule', welcome: 'sure', loss: 'real', fades: 'hours' } as const;
      const before = [`want|${id}|missing`, `sort|${item.external}`].map((key) =>
        addNudge(
          {
            ...{ key, topic: topic(item), kind: 'want', title: key },
            label: OWNER_SAID,
            woke: [],
            want: id,
            said: rule,
            at: NOW,
          },
          NOW,
        ),
      );
      told(item, id);
      const real = vi.mocked(dropNudge).getMockImplementation();
      vi.mocked(dropNudge)
        .mockImplementationOnce((...args) => real?.(...args) ?? false)
        .mockImplementationOnce(() => {
          throw new Error('full');
        });
      expect(seeToWishes(config, NOW)).toContain('full');
      expect(before.map((n) => readNudge(n ?? 0)?.state)).toEqual(['new', 'new']);
    });

    it('a summary settles first which line meets a wish', async () => {
      await pass(at(17));
      const id = wished({ channel: 'digest' });
      const [first, second] = [told(mailFrom(), id), told(mailFrom(), id)];
      vi.setSystemTime(at(18));
      const job: Job = { id: 0, runner: 'nudges', ref: DIGEST, woke: [], cause: DIGEST, tries: 1, before: [] };
      await runner().run(job, { signal: new AbortController().signal });
      expect(readNudge(second)).toMatchObject({ want: undefined, kind: 'news' });
      expect(readNudge(first)).toMatchObject({ want: id, digest: expect.any(Number) });
    });

    it('the rest is told when the wishes can’t be read', async () => {
      told(mailFrom(), wished());
      vi.mocked(openWants).mockImplementation(() => {
        throw new Error('locked');
      });
      const job: Job = { id: 0, runner: 'nudges', ref: DELIVER, woke: [], cause: DELIVER, tries: 1, before: [] };
      const run = runner().run(job, { signal: new AbortController().signal });
      await expect(run).resolves.toContain('1 shown');
      vi.mocked(openWants).mockReset();
    });

    it('what was taken back counts as found while its look goes on', () => {
      const id = wished();
      const item = mailFrom();
      const n = told(item, id);
      lookIs(item, 'waiting');
      nudges.withdrawNudges(topic(item), { now: NOW, shown: false, acted: false, why: 'x' });
      seeToWishes(config, NOW);
      expect(readNudge(n)?.want).toBe(id);
      getDb().prepare("UPDATE jobs SET state = 'done'").run();
      seeToWishes(config, NOW);
      expect(readNudge(n)?.want).toBeUndefined();
    });

    it('that it hasn’t come waits for the end of the quiet hours', () => {
      const id = wished(BY);
      mailRead(at(0, 2, 30));
      seeToWishes(config, at(0, 3, 30));
      expect(nudgesAbout(`want:${id}`)[0].after).toBe(at(7, 30, 30));
    });
  });
});
