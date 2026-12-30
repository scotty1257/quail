import { createHash } from 'node:crypto';
import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { signedText } from '../src/doorbell/types';
import type { AssistantView } from '../src/interaction/assistant';
import { type DoorbellList, heardSaid, NOTHING_WAITS, type PhoneCard, phoneButtons } from '../web/src/doorbell';
import { forgetAssistant } from '../web/src/sidebar';
import type { Request } from '../web/src/views/page';
import { FakeEvent, type FakeNode, installFakeWindow } from './fake-dom';
import { Authenticator } from './fakes/authenticator';

/*
 * The Assistant page on quail web, drawing what the Mac posted through the doorbell (web/src/doorbell.ts,
 * web/src/views/assistant/Phone.tsx): a yes is signed by the passkey over that card and that posting, a Stop needs the
 * sign-in alone, and the page says when the Mac was last heard.
 */

const MINUTE = 60_000;
const NOW = new Date(2026, 11, 30, 9, 30).getTime();

function posted(over: Partial<PhoneCard> = {}): PhoneCard {
  return {
    name: 'digest-1',
    what: 'waiting',
    shown: { title: 'Send a mail to ana@example.com', rows: [{ label: 'To', value: 'ana@example.com' }], body: 'Hi' },
    because: ['a mail from ana@example.com, 09:12'],
    until: NOW + 60 * MINUTE,
    nonce: 'n0nce-made-by-the-mac-1',
    ...over,
  };
}

describe('what the phone says', () => {
  it('gives each card the answers it takes', () => {
    const labels = (what: PhoneCard['what']) => phoneButtons({ what }).map((b) => `${b.label}:${b.say}`);
    expect(labels('waiting')).toEqual(['Yes:yes', 'No:no']);
    expect(labels('held')).toEqual(['Stop:stop']);
    expect(labels('told')).toEqual(['Put away:no']);
    expect(labels('question')).toEqual([]);
  });

  it('says when the Mac was last heard, by the server clock', () => {
    expect(heardSaid({ now: NOW })).toBe("Your Mac hasn't been in touch since quail on the web last started.");
    expect(heardSaid({ now: NOW, heard: NOW - MINUTE })).toBe('Your Mac is in touch.');
    expect(heardSaid({ now: NOW, heard: NOW - 12 * MINUTE })).toBe('Your Mac was last heard 12 minutes ago.');
    expect(heardSaid({ now: NOW, heard: new Date(2026, 11, 30, 7, 5).getTime() })).toBe(
      'Your Mac was last heard 07:05.',
    );
  });
});

let win = installFakeWindow();
let createRoot: typeof import('react-dom/client').createRoot;
let Page: typeof import('../web/src/views/Assistant');
const mounted: { root: Root; node: FakeNode }[] = [];

beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  Page = await import('../web/src/views/Assistant');
});

/** What the page sent to the server and asked of the passkey. */
let posts: { path: string; body: Record<string, unknown> }[] = [];
let asked: CredentialRequestOptions[] = [];
let list: DoorbellList;
const key = new Authenticator();

beforeEach(() => {
  win = installFakeWindow();
  posts = [];
  asked = [];
  list = { cards: [], heard: NOW - 3 * MINUTE, posted: NOW - 3 * MINUTE, now: NOW };
  vi.stubGlobal('CSS', { supports: () => false, escape: (s: string) => s });
  vi.stubGlobal('location', { hostname: 'quail.example' });
  vi.stubGlobal('navigator', {
    userAgent: 'test',
    credentials: {
      get: async (o: CredentialRequestOptions) => {
        asked.push(o);
        const challenge = Buffer.from(o.publicKey?.challenge as ArrayBuffer).toString('base64url');
        return key.credential(challenge);
      },
    },
  });
  vi.stubGlobal('fetch', async (path: string, init: RequestInit = {}) => {
    if (path === '/api/doorbell/cards') return Response.json(list);
    if (path === '/api/doorbell/answer') {
      posts.push({ path, body: JSON.parse(String(init.body)) });
      return Response.json({ text: 'Your Mac is asleep. It does this when it wakes.' }, { status: 202 });
    }
    return Response.json({ error: 'no' }, { status: 404 });
  });
});

afterEach(async () => {
  for (const { root, node } of mounted.splice(0)) {
    await act(async () => root.unmount());
    node.parentNode?.removeChild(node);
  }
  vi.unstubAllGlobals();
  forgetAssistant();
});

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

/** quail.fly's engine: it has no assistant of its own. */
const offView = {
  rev: 1,
  now: NOW,
  on: false,
  state: 'off',
  status: 'The assistant is off.',
  waiting: [],
  questions: [],
  held: [],
  unknown: [],
} as unknown as AssistantView;

async function render() {
  const request = (async (method: string) => {
    if (method === 'assistant.get') return { view: offView };
    if (method === 'assistant.receipts') return { receipts: [] };
    return { text: 'Done.' };
  }) as unknown as Request;
  const node = win.document.createElement('div');
  win.document.body.appendChild(node);
  const root = createRoot(node as unknown as HTMLElement);
  mounted.push({ root, node });
  await act(async () => {
    root.render(createElement(Page.AssistantPage, { request, atTheMac: false }));
  });
  await settle();
  await settle();
  const button = (label: string) => {
    const found = node.querySelectorAll('button').find((b) => b.textContent === label);
    if (!found) throw new Error(`no button ${label}`);
    return found;
  };
  const click = async (b: FakeNode) => {
    const e = new FakeEvent('click', { timeStamp: await win.read() });
    await act(async () => {
      b.dispatchEvent(e);
    });
    await settle();
    await settle();
  };
  return { node, button, click };
}

describe('the page on quail web', () => {
  it("draws the Mac's cards whole, says when the Mac was heard, and not the server's own assistant", async () => {
    list.cards = [posted()];
    const p = await render();
    const text = p.node.textContent;
    expect(text).toContain('Your Mac was last heard 3 minutes ago.');
    expect(text).toContain('Send a mail to ana@example.com');
    expect(text).toContain('Because of: a mail from ana@example.com, 09:12');
    expect(text).not.toContain(Page.TURN_ON_AT_THE_MAC);
  });

  it('says so when nothing waits', async () => {
    const p = await render();
    expect(p.node.textContent).toContain(NOTHING_WAITS);
  });

  it('signs a yes with the passkey, over this card and this posting, and sends it whole', async () => {
    const card = posted();
    list.cards = [card];
    const p = await render();
    await p.click(p.button('Yes'));
    expect(asked).toHaveLength(1);
    const { publicKey } = asked[0];
    const challenge = Buffer.from(publicKey?.challenge as ArrayBuffer);
    expect(challenge.equals(createHash('sha256').update(signedText(card, 'yes')).digest())).toBe(true);
    expect(publicKey?.rpId).toBe('quail.example');
    expect(publicKey?.userVerification).toBe('required');
    expect(posts).toHaveLength(1);
    expect(posts[0].body).toMatchObject({ name: 'digest-1', say: 'yes', signed: { id: key.id.toString('base64url') } });
    expect(p.node.textContent).toContain('Your Mac is asleep. It does this when it wakes.');
  });

  it('sends Stop and No with the sign-in alone, and Pause', async () => {
    list.cards = [posted({ name: 'h', what: 'held', due: NOW + 5 * MINUTE }), posted({ name: 'w' })];
    const p = await render();
    await p.click(p.button('Stop'));
    await p.click(p.button('No'));
    await p.click(p.button('Pause the assistant'));
    expect(asked).toEqual([]);
    expect(posts.map((x) => x.body)).toEqual([{ name: 'h', say: 'stop' }, { name: 'w', say: 'no' }, { say: 'pause' }]);
  });

  it("signs a question's answer with its words", async () => {
    const card = posted({
      name: 'question:4',
      what: 'question',
      shown: { title: 'Which day?', rows: [] },
      choices: ['Thursday', 'Friday'],
    });
    list.cards = [card];
    const p = await render();
    await p.click(p.button('Friday'));
    const challenge = Buffer.from(asked[0].publicKey?.challenge as ArrayBuffer);
    expect(
      challenge.equals(
        createHash('sha256')
          .update(signedText(card, 'reply', 'Friday'))
          .digest(),
      ),
    ).toBe(true);
    expect(posts[0].body).toMatchObject({ name: 'question:4', say: 'reply', text: 'Friday' });
  });

  it('a press that came as the card appeared does nothing', async () => {
    list.cards = [posted()];
    const p = await render();
    await act(async () => {
      p.button('No').dispatchEvent(new FakeEvent('click', { timeStamp: performance.now() }));
    });
    await settle();
    expect(posts).toEqual([]);
  });
});
