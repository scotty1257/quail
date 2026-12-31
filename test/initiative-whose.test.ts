import { describe, expect, it } from 'vitest';
import { type Fit, fitOf, type Sender, type WishChannel, wish, wishMay } from '../src/initiative/whose';

const sender = (address: string, name?: string, o: Partial<Sender> = {}): Sender => ({
  address,
  name,
  proven: true,
  known: false,
  ...o,
});

describe('fitOf', () => {
  it.each<[who: string, s: Sender, fit: Fit]>([
    // An address or a domain is that place itself, or one under it.
    ['vattenfall.se', sender('faktura@vattenfall.se'), 'sure'],
    ['@vattenfall.se', sender('x@mail.vattenfall.se'), 'sure'],
    [' Vattenfall.SE ', sender('faktura@vattenfall.se'), 'sure'],
    ['ana@example.com', sender('ana@example.com', undefined, { byAddress: true }), 'sure'],
    // Only her domain is proven: anyone there could have written her From.
    ['ana@example.com', sender('ana@example.com'), 'name'],
    ['ana@example.com', sender('bob@example.com', 'ana@example.com'), 'no'],
    ['ana@example.com', sender('ana@mail.example.com'), 'no'],
    ['vattenfall.se', sender('x@notvattenfall.se'), 'no'],
    ['vattenfall.se', sender('x@vattenfall.se.eve.example', 'vattenfall.se'), 'no'],
    ['vattenfall.se', sender('vattenfall.se@eve.example'), 'no'],
    ['eve.example', sender('"x@vattenfall.se"@eve.example'), 'sure'],
    ['vattenfall.se', sender('"x@vattenfall.se"@eve.example'), 'no'],
    // Nobody checked that it comes from there.
    ['vattenfall.se', sender('faktura@vattenfall.se', 'V', { proven: false }), 'name'],
    // A name is what they call themselves, by whole words and in this order.
    ['Vattenfall', sender('x@eve.example', 'Vattenfall'), 'name'],
    ['Vattenfall', sender('faktura@vattenfall.se', 'Vattenfall AB'), 'name'],
    ['Vattenfall', sender('faktura@vattenfall.se'), 'no'],
    ['Dr. Berg', sender('a@example.com', 'dr berg'), 'name'],
    ['Åsa', sender('a@example.com', 'Öberg, Åsa'), 'name'],
    ['Åsa Öberg', sender('a@example.com', 'Öberg, Åsa'), 'no'],
    ['ana', sender('d@example.com', 'Diana Berg'), 'no'],
    ['Ana Berg', sender('d@example.com', 'Ana'), 'no'],
    // A wish that names nobody fits nobody by name.
    ['', sender('a@example.com', 'Ana'), 'no'],
    ['!', sender('a@example.com', '!'), 'no'],
  ])('"%s" and %o: %s', (who, s, fit) => {
    expect(fitOf(who, s)).toBe(fit);
  });
});

describe('wishMay', () => {
  const first = { told: false, woken: 0 };
  const may = (who: string, s: Sender, o = first, channel: WishChannel = 'now') =>
    wishMay(channel, fitOf(who, s), s, o);

  const vattenfall = sender('faktura@vattenfall.se', 'Vattenfall');
  const ana = sender('ana@example.com', 'Ana', { known: true });
  /** Her own domain is proven, and says nothing about who she says she is. */
  const eve = sender('x@eve.example', 'Vattenfall');

  it('may wake the owner for the domain they named, or for somebody they have written to', () => {
    expect(may('vattenfall.se', vattenfall)).toEqual({ most: 'now', pressing: true });
    expect(may('Ana', ana)).toEqual({ most: 'now', pressing: true });
    // Sorting found that it meets the wish, which names nobody.
    expect(may('', ana)).toEqual({ most: 'now', pressing: true });
  });

  it('wakes them three times in a night at most', () => {
    expect(may('vattenfall.se', vattenfall, { told: false, woken: 2 }).pressing).toBe(true);
    expect(may('vattenfall.se', vattenfall, { told: false, woken: 3 })).toEqual({ most: 'now', pressing: false });
  });

  it('wakes nobody for a wish that did not ask for it', () => {
    expect(may('Ana', ana, first, 'break')).toEqual({ most: 'break', pressing: false });
    expect(may('Ana', ana, first, 'digest')).toEqual({ most: 'digest', pressing: false });
  });

  it('interrupts once a day, and never at night, for a stranger who only calls themselves that', () => {
    expect(may('Vattenfall', eve)).toEqual({ most: 'break', pressing: false });
    expect(may('Vattenfall', eve, { told: true, woken: 0 })).toEqual({ most: 'digest', pressing: false });
    expect(may('Vattenfall', eve, first, 'digest')).toEqual({ most: 'digest', pressing: false });
    expect(may('Vattenfall', vattenfall)).toEqual({ most: 'break', pressing: false });
  });

  it('keeps what nobody could check for the summary, though it has the address of somebody they know', () => {
    const forged = [
      { ...vattenfall, proven: false },
      { ...ana, proven: false },
    ];
    for (const s of forged) expect(may(s.address, s)).toEqual({ most: 'digest', pressing: false });
  });

  it('never wakes them for a wish that names an address whose domain alone is proven', () => {
    const stranger = sender('ana@example.com', 'Ana');
    expect(may('ana@example.com', { ...stranger, byAddress: true })).toEqual({ most: 'now', pressing: true });
    expect(may('ana@example.com', stranger)).toEqual({ most: 'break', pressing: false });
  });
});

describe('the shape of a wish', () => {
  const said = { about: 'mail', who: 'vattenfall.se', when: 'soon', every: false, by: '2027-01-08' };

  it('takes what a model read in the words of the owner', () => {
    expect(wish.parse(said)).toEqual(said);
    expect(wish.parse({ ...said, about: 'other', who: '', by: '' })).toMatchObject({ about: 'other' });
  });

  it.each([
    ['a field nobody asked for', { ...said, grant: 'mail.send' }],
    ['another way to be told', { ...said, when: 'now' }],
    ['something else to watch', { ...said, about: 'web' }],
    ['a page of text for a name', { ...said, who: 'x'.repeat(101) }],
    ['a sentence for a day', { ...said, by: 'in a week or so' }],
    ['a word for yes', { ...said, every: 'yes' }],
    ['nothing about when', { ...said, when: undefined }],
  ])('refuses %s', (_, v) => {
    expect(wish.safeParse(v).success).toBe(false);
  });
});
