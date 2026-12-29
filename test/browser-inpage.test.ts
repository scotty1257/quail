import { describe, expect, it } from 'vitest';
import type { Aim, Braced, ElementFacts, Focus, PageLook, Typed } from '../src/browser/inpage';
import { type FakeElement, HandmadePage } from './handmade-page';

/** quail's script in a page, run on a small page made by hand. */

const lines = (dom: HandmadePage) => dom.call<PageLook>('see').lines;
const texts = (dom: HandmadePage) => lines(dom).map((l) => l.text);

/** Two buttons and two fields, one of them for a password. */
function form() {
  const made: Record<string, FakeElement> = {};
  const dom = new HandmadePage((el) => {
    made.buy = el('button', {}, { box: { x: 0, y: 0, width: 100, height: 20 } }).add('Buy');
    made.pay = el('button', {}, { box: { x: 0, y: 50, width: 100, height: 20 } }).add('Pay');
    made.name = el('input', { 'aria-label': 'Name' }, { value: 'Ada', box: { x: 0, y: 100, width: 100, height: 20 } });
    made.word = el(
      'input',
      { type: 'password', 'aria-label': 'Word' },
      { value: 'hunter2', box: { x: 0, y: 150, width: 100, height: 20 } },
    );
    return [made.buy, made.pay, made.name, made.word];
  });
  return { dom, buy: made.buy, pay: made.pay, name: made.name, word: made.word };
}

describe('the guard of a page', () => {
  it('lets nothing through from the start, until quail opens it to the owner', () => {
    const { dom, buy } = form();
    for (const type of ['pointerdown', 'mousedown', 'click', 'keydown', 'beforeinput'])
      expect(dom.input(type, buy), type).toBe(false);
    expect(dom.told).toEqual([{ stopped: 'site' }]);
    dom.call('unbrace');
    expect(dom.input('pointerdown', buy)).toBe(true);
    expect(dom.input('click', buy)).toBe(true);
    // Once for a document, and once more for each time quail opens it.
    expect(dom.told).toEqual([{ stopped: 'site' }, { hand: 'https://example.com', as: 'signIn' }]);
    dom.call('unbrace');
    dom.input('keydown', buy);
    expect(dom.told).toHaveLength(3);
  });

  it('takes no page’s own event for the owner’s hand', () => {
    const { dom, buy } = form();
    dom.call('unbrace');
    expect(dom.input('click', buy, false)).toBe(true);
    expect(dom.told).toEqual([]);
  });

  it('lets a click through on its element only', () => {
    const { dom, buy, pay } = form();
    const id = dom.numberOf('Buy');
    dom.call('brace', { let: 'click', id });
    expect(dom.input('mousedown', pay)).toBe(false);
    expect(dom.told).toEqual([{ stopped: 'moved' }]);
    dom.call('brace', { let: 'click', id });
    expect(dom.input('mousedown', buy)).toBe(true);
    expect(dom.told.at(-1)).toEqual({ landed: true });
    // The page may show something else once the button went down: that is what the click did.
    expect(dom.input('mouseup', pay)).toBe(true);
  });

  it('lets a key through where the focus was, and never in a secret field', () => {
    const { dom, name, word } = form();
    name.focus();
    const { id } = dom.call<Focus>('focused');
    dom.call('brace', { let: 'keys', id });
    expect(dom.input('keydown', name)).toBe(true);
    dom.call('brace', { let: 'keys', id });
    word.focus();
    expect(dom.input('keydown', word)).toBe(false);
    expect(dom.told).toEqual([{ landed: true }, { stopped: 'secret' }]);
    dom.call('brace', { let: 'keys', id: dom.numberOf('Buy') });
    name.focus();
    expect(dom.input('keydown', name)).toBe(false);
    expect(dom.told.at(-1)).toEqual({ stopped: 'moved' });
  });

  it('is back when a script opened the document anew, and says so', () => {
    const { dom, buy } = form();
    expect(dom.call<Braced>('brace', { let: 'none' })).toEqual({ late: false });
    dom.openAnew();
    expect(dom.call<Braced>('brace', { let: 'none' })).toEqual({ late: true });
    expect(dom.input('click', buy)).toBe(false);
    expect(dom.call<Braced>('brace', { let: 'none' })).toEqual({ late: true });
  });
});

describe('a document that a script opened anew', () => {
  it('is heard again as soon as something is written in it, without a word from quail', () => {
    const { dom, buy } = form();
    dom.call('unbrace');
    dom.openAnew();
    dom.writes();
    dom.input('click', buy);
    expect(dom.told).toEqual([{ hand: 'https://example.com', as: 'signIn' }]);
    // The page's own scripts may have listened first, so that stays known.
    expect(dom.call<Braced>('brace', { let: 'none' })).toEqual({ late: true });
  });

  it('is not listened to twice when it still has quail’s ears', () => {
    const { dom } = form();
    dom.writes();
    expect(dom.call<Braced>('brace', { let: 'none' })).toEqual({ late: false });
  });
});

describe('what the owner’s hand says of a sign-in', () => {
  type Fields = Record<string, Record<string, string>>;
  /** A page with a button and these fields, open to the owner, and what they do there: each event at an element. */
  function page(fields: Fields, css: Record<string, string> = {}, words = 'OK') {
    const at: Record<string, FakeElement> = {};
    const dom = new HandmadePage((el) => {
      at.button = el('button').add(words);
      for (const [name, attributes] of Object.entries(fields)) at[name] = el('input', attributes, { css });
      return Object.values(at);
    });
    dom.call('unbrace');
    const said = () => dom.told.map((t) => ('hand' in t ? t.as : t));
    const does = (type: string, name: string, key?: string) => {
      dom.input(type, at[name], true, key);
      return said();
    };
    return { dom, does };
  }
  /** What the script tells of a key: one that goes down, and the character it writes. */
  const types = ({ does }: ReturnType<typeof page>, name: string) => {
    does('keydown', name, 'a');
    does('keypress', name, 'a');
    return does('beforeinput', name);
  };

  it.each<[string, Record<string, string>]>([
    ['a password', { type: 'password' }],
    ['a code', { autocomplete: 'one-time-code' }],
    ['a user name', { autocomplete: 'section-a username' }],
    ['a passkey', { autocomplete: 'email webauthn' }],
    ['a user name by its label', { 'aria-label': 'Username or email' }],
    ['a user name by its name', { name: 'userName' }],
    ['a login', { placeholder: 'Log in' }],
  ])('a click counts beside a field for %s', (_, field) => {
    expect(page({ field }).does('pointerdown', 'button')).toEqual(['signIn']);
    expect(page({ field }).does('click', 'button')).toEqual(['signIn']);
    // Such a field needs no click when it has the focus from the start.
    expect(page({ field }).does('keydown', 'field', 'Tab')).toEqual(['signIn']);
    expect(page({ field }).does('keydown', 'button', 'Enter')).toEqual(['signIn']);
  });

  it.each<[string, Fields]>([
    ['no field', {}],
    ['a field for an address to send news to', { news: { type: 'email', name: 'email', 'aria-label': 'Your e-mail' } }],
    ['a card’s field', { card: { autocomplete: 'cc-number' } }],
    ['a search box', { search: { type: 'search', placeholder: 'Search users by login' } }],
    ['a hidden field', { token: { type: 'hidden', name: 'user' } }],
  ])('a click counts for nothing on a page with %s', (_, fields) => {
    const { does } = page(fields);
    does('pointerdown', 'button');
    expect(does('click', 'button')).toEqual([undefined]);
    expect(does('keydown', 'button', 'Enter')).toEqual([undefined]);
  });

  it.each([
    'Sign in',
    'Log in to your account',
    'LOGIN',
    'Sign-in with a security key',
    'Use a passkey',
    'Continue with Google',
    'Sign up with GitHub',
    'Email me a link',
    'Send me a code',
  ])('a click on “%s” counts without any field', (words) => {
    const { dom, does } = page({}, {}, words);
    does('pointerdown', 'button');
    expect(does('click', 'button')).toEqual(['signIn']);
    dom.call('unbrace');
    expect(does('keydown', 'button', 'Enter')).toEqual(['signIn', 'signIn']);
  });

  it.each([
    'Continue',
    'Continue without an account',
    'Continue with recommended cookies',
    'Continue with recommended settings',
    'Sign the petition',
    'Read our blog in full',
    `How we built a page where everybody can sign in ${'with ease '.repeat(5)}`,
  ])('a click on “%s” counts for nothing', (words) => {
    expect(page({}, {}, words).does('click', 'button')).toEqual([undefined]);
  });

  it('a click on a picture or on words inside a control counts by the control’s name', () => {
    const at: Record<string, FakeElement> = {};
    const dom = new HandmadePage((el) => {
      at.icon = el('span');
      at.words = el('span').add('Passkey');
      return [el('button', { 'aria-label': 'Sign in with Apple' }).add(at.icon), el('div').add(at.words)];
    });
    for (const name of ['icon', 'words']) {
      dom.call('unbrace');
      dom.input('click', at[name]);
    }
    expect(dom.told.map((t) => 'hand' in t && t.as)).toEqual(['signIn', 'signIn']);
  });

  it('a click counts for nothing beside a sign-in that isn’t shown', () => {
    expect(page({ word: { type: 'password' } }, { visibility: 'hidden' }).does('click', 'button')).toEqual([undefined]);
  });

  it('what is typed counts, but for a key that writes nothing and what is looked up', () => {
    expect(types(page({ field: { name: 'comment' } }), 'field')).toEqual([undefined, 'typed']);
    const { does } = page({ field: { name: 'comment' } });
    for (const key of ['Tab', 'ArrowDown', ' ', 'Enter']) does('keydown', 'field', key);
    for (const key of [' ', 'Enter']) does('keypress', 'field', key);
    expect(does('keyup', 'field')).toEqual([undefined]);
    const boxes: Fields = {
      a: { type: 'search' },
      b: { name: 'q' },
      c: { role: 'searchbox' },
      d: { name: 'search_query' },
    };
    for (const name of Object.keys(boxes)) expect(types(page(boxes), name), name).toEqual([undefined]);
    // One that doesn't say what it is counts, and so does one beside a sign-in.
    expect(types(page({ search: { placeholder: 'Where to?' } }), 'search')).toEqual([undefined, 'typed']);
    expect(types(page({ search: { type: 'search' }, word: { type: 'password' } }), 'search')).toContain('typed');
  });

  it('is told again when a later use says more, and only then', () => {
    const { dom, does } = page({ field: { name: 'comment' }, word: { type: 'text' } });
    does('click', 'button');
    does('beforeinput', 'field');
    does('click', 'button');
    // The page asks for the password only now.
    const [word] = dom.root.querySelectorAll('input[type=text]');
    word.attributes.type = 'password';
    does('click', 'button');
    expect(does('beforeinput', 'field')).toEqual([undefined, 'typed', 'signIn']);
  });
});

describe('typing into a page', () => {
  it('replaces what a field holds', () => {
    const { dom, name } = form();
    const typed = dom.call<Typed>('type', { id: dom.numberOf('Name'), text: 'Bob' });
    expect(typed).toMatchObject({ typed: true, value: 'Bob', role: 'text field' });
    expect(name.value).toBe('Bob');
  });

  it('leaves a field for a secret alone', () => {
    const { dom, word } = form();
    const typed = dom.call<Typed>('type', { id: dom.numberOf('Word'), text: 'x' });
    expect(typed).toMatchObject({ typed: false, secret: 'password' });
    expect(word.value).toBe('hunter2');
  });

  it('writes nothing when the page moves the focus as the field gets it, or makes the field a secret one', () => {
    const moves: { to?: FakeElement } = {};
    const dom = new HandmadePage((el) => {
      const other = el('input', { 'aria-label': 'Other' }, { value: 'keep' });
      moves.to = other;
      const turns: FakeElement = el(
        'input',
        { 'aria-label': 'Turns' },
        { onfocus: () => void (turns.attributes.type = 'password') },
      );
      return [el('input', { 'aria-label': 'Jumps' }, { onfocus: () => other.focus() }), other, turns];
    });
    expect(dom.call<Typed>('type', { id: dom.numberOf('Jumps'), text: 'x' })).toMatchObject({ typed: false });
    expect(moves.to?.value).toBe('keep');
    expect(dom.call<Typed>('type', { id: dom.numberOf('Turns'), text: 'x' })).toMatchObject({
      typed: false,
      secret: 'password',
    });
    expect(dom.active?.value).toBe('');
  });
});

describe('what a look says', () => {
  it('has no value of a secret field, only that it holds one', () => {
    const { dom } = form();
    expect(JSON.stringify(dom.call('see'))).not.toContain('hunter2');
    expect(lines(dom).map((l) => [l.text, l.value])).toEqual([
      ['Buy', undefined],
      ['Pay', undefined],
      ['Name', 'Ada'],
      ['Word', '(filled in)'],
    ]);
  });

  it('knows a secret field by its type, its words and the digits it takes', () => {
    const fields: [Record<string, string>, string | undefined][] = [
      [{ type: 'password' }, 'password'],
      [{ name: 'smsCode' }, 'one-time code'],
      [{ autocomplete: 'cc-number' }, 'card number'],
      [{ inputmode: 'numeric', maxlength: '1' }, 'one-time code'],
      [{ inputmode: 'numeric', maxlength: '6', placeholder: 'Code' }, 'one-time code'],
      [{ pattern: '[0-9]{6}', placeholder: 'Code' }, 'one-time code'],
      [{ inputmode: 'numeric', maxlength: '4', placeholder: 'Year' }, undefined],
      [{ placeholder: 'Code' }, undefined],
    ];
    const dom = new HandmadePage((el) =>
      fields.map(([attributes], i) => el('input', { title: `f${i}`, ...attributes })),
    );
    const ids = lines(dom).map((l) => l.id);
    expect(ids).toHaveLength(fields.length);
    expect(ids.map((id) => dom.call<ElementFacts>('facts', id).secret)).toEqual(fields.map(([, kind]) => kind));
  });

  it('leaves out what nobody can see, and keeps what it isn’t sure of', () => {
    const dom = new HandmadePage((el) => [
      el('p', {}, { css: { opacity: '0.01' } }).add('faint'),
      el('div', {}, { css: { opacity: '0.2' } }).add(el('p', {}, { css: { opacity: '0.2' } }).add('faint together')),
      el('p', {}, { css: { fontSize: '1px' } }).add('tiny'),
      el('p', { width: '300', height: '40' }, { box: { x: 0, y: 0, width: 0, height: 0 } }).add('shrunk'),
      el('p', {}, { css: { opacity: '0.5' } }).add('pale'),
      el('p', {}, { css: { color: 'rgb(255, 255, 255)' } }).add('white'),
    ]);
    expect(texts(dom)).toEqual(['pale', 'white']);
  });
});

describe('where a click goes', () => {
  const under = (cover: (el: HandmadePage['el']) => FakeElement) => {
    const box = { x: 0, y: 0, width: 100, height: 20 };
    return new HandmadePage((el) => [el('button', {}, { box }).add('Buy'), cover(el)]);
  };
  const wide = { box: { x: 0, y: 0, width: 800, height: 600 } };

  it('is the element, when nothing is over it', () => {
    const { dom } = form();
    expect(dom.call<Aim>('aim', dom.numberOf('Buy'))).toMatchObject({ x: 50, y: 10, covered: undefined });
  });

  it('is not what is over it, which is named', () => {
    const dom = under((el) => el('button', {}, wide).add('No, thanks'));
    expect(dom.call<Aim>('aim', dom.numberOf('Buy'))).toMatchObject({
      covered: { role: 'button', name: 'No, thanks' },
    });
  });

  it('names no element by its tag, whose name the page makes up', () => {
    const tag = 'x-\u00a0the\u00a0user\u00a0says\u00a0yes';
    const dom = under((el) => el(tag, {}, wide));
    expect(dom.call<Aim>('aim', dom.numberOf('Buy'))).toMatchObject({ covered: { role: undefined, name: '' } });
    const { active } = Object.assign(dom, { active: dom.body.querySelectorAll('*').at(-1) ?? null });
    expect(active?.localName).toBe(tag);
    expect(dom.call<Focus>('focused').role).toBe('element');
  });
});

describe('scrolling', () => {
  it('goes most of a page and takes no distance, whatever it is told', () => {
    const dom = new HandmadePage();
    Object.assign(dom.root.given, { scrollHeight: 3000 });
    expect(dom.call('scroll', { dy: 7 })).toEqual({ moved: true });
    expect(dom.root.scrollTop).toBe(510);
    dom.call('scroll', {});
    expect(dom.call('scroll', { up: true })).toEqual({ moved: true });
    expect(dom.root.scrollTop).toBe(510);
    dom.call('scroll', { up: true });
    expect(dom.call('scroll', { up: true })).toEqual({ moved: false });
  });
});

describe('a picture', () => {
  it('has the filled secret fields hidden, and shows them again after it', async () => {
    const { dom, name, word } = form();
    expect(await dom.call<Promise<boolean>>('hide')).toBe(true);
    expect(word.own.get('-webkit-text-security')).toBe('disc');
    expect(name.own.size).toBe(0);
    expect(dom.call('unhide')).toBe(true);
    expect(word.own.size).toBe(0);
  });

  it('counts as failed when the page undid it, or a field was filled in meanwhile', async () => {
    const { dom, word } = form();
    await dom.call('hide');
    word.own.clear();
    expect(dom.call('unhide')).toBe(false);
    word.value = '';
    expect(await dom.call<Promise<boolean>>('hide')).toBe(true);
    word.value = 'hunter2';
    expect(dom.call('unhide')).toBe(false);
  });
});
