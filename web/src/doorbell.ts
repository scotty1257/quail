import { type PhoneAnswer, type Posted, signedText } from '../../src/doorbell/types';
import { momentSaid } from './assistant';
import { appBridge } from './iosapp';
import { credentialJSON, fromB64url } from './webauthn';

/**
 * The phone's half of the doorbell (core 12.6): the cards the Mac posted to quail web, read from /api/doorbell/cards,
 * the answers sent back, and the push that rings this phone. Security-sensitive: a yes and a reply are signed by the
 * owner's passkey on that press, over the very card and posting shown, and the Mac checks the signature itself. The
 * page draws only what the Mac posted, never anything of the server's own.
 */

/** A card as the phone gets it: as the Mac posted it, without when to ring. */
export type PhoneCard = Omit<Posted, 'ring'>;

/** What /api/doorbell/cards answers: the list, when it came, when the Mac was last heard, and the server's clock. */
export interface DoorbellList {
  cards: PhoneCard[];
  posted?: number;
  heard?: number;
  now: number;
}

/** What the Mac sends for a press, as the phone may make it. */
export type PhoneSay = PhoneAnswer['say'];

/** A button of a card on the phone: what it sends, and whether the passkey signs it. */
export interface PhoneButton {
  say: Exclude<PhoneSay, 'pause' | 'reply'>;
  label: string;
  rank: 'primary' | 'secondary';
}

/**
 * The buttons a card has on the phone. A yes needs the passkey; No and Stop only take away, so the sign-in is enough.
 * A question is answered by its choices or a text, signed too, and a told card is only put away.
 */
export function phoneButtons(card: Pick<PhoneCard, 'what'>): PhoneButton[] {
  switch (card.what) {
    case 'waiting':
      return [
        { say: 'yes', label: 'Yes', rank: 'primary' },
        { say: 'no', label: 'No', rank: 'secondary' },
      ];
    case 'held':
      return [{ say: 'stop', label: 'Stop', rank: 'primary' }];
    case 'told':
      return [{ say: 'no', label: 'Put away', rank: 'secondary' }];
    default:
      return [];
  }
}

/**
 * When the Mac was last heard, in a sentence. `now` is the server's clock as the list gave it, so a phone whose own
 * clock is off still says it right.
 */
export function heardSaid(list: Pick<DoorbellList, 'heard' | 'now'>): string {
  if (list.heard === undefined) return "Your Mac hasn't been in touch since quail on the web last started.";
  const ago = list.now - list.heard;
  if (ago < 2 * 60_000) return 'Your Mac is in touch.';
  if (ago < 60 * 60_000) return `Your Mac was last heard ${Math.round(ago / 60_000)} minutes ago.`;
  return `Your Mac was last heard ${momentSaid(list.heard, list.now)}.`;
}

/** What the phone says while nothing waits. */
export const NOTHING_WAITS = 'Nothing waits for you.';

/** Reads the list. Undefined when this server has no doorbell for this page: signed out, or it refused. */
export async function readDoorbell(): Promise<DoorbellList | undefined> {
  try {
    const res = await fetch('/api/doorbell/cards', { credentials: 'same-origin' });
    if (!res.ok) return undefined;
    const list = (await res.json()) as DoorbellList;
    return Array.isArray(list.cards) && typeof list.now === 'number' ? list : undefined;
  } catch {
    return undefined;
  }
}

/** Sends an answer; resolves with the server's sentence (the Mac has it, or it is asleep), throws its refusal. */
export async function sendAnswer(answer: PhoneAnswer): Promise<string> {
  const res = await fetch('/api/doorbell/answer', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(answer),
  });
  const reply = (await res.json().catch(() => ({}))) as { text?: string; error?: string };
  if (!res.ok) throw new Error(reply.error ?? `The server answered ${res.status}.`);
  return reply.text ?? '';
}

const NO_PASSKEY_IN_THE_APP = "The Quail app can't use your passkey. Open quail in Safari to answer this.";
const NO_PASSKEYS = "This browser can't use a passkey. Open quail in one that can to answer this.";

/**
 * The passkey's signature over this card, this posting of it and this answer: a WebAuthn assertion whose challenge is
 * the SHA-256 of signedText. The owner shows it is them (Face ID, a code) on this press; the Mac checks it.
 */
export async function signedBy(card: Pick<PhoneCard, 'name' | 'nonce'>, say: 'yes' | 'reply', text = '') {
  if (appBridge()) throw new Error(NO_PASSKEY_IN_THE_APP);
  if (typeof navigator.credentials?.get !== 'function') throw new Error(NO_PASSKEYS);
  const challenge = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(signedText(card, say, text)));
  const cred = (await navigator.credentials.get({
    publicKey: { challenge, rpId: location.hostname, userVerification: 'required', timeout: 120_000 },
  })) as PublicKeyCredential;
  return credentialJSON(cred);
}

/** How this browser stands with quail's notifications. */
export type RingState = 'on' | 'off' | 'denied' | 'addToHomeScreen' | 'unsupported';

/** The push manager of Apple's declarative web push, which needs no service worker. */
type WindowPush = { pushManager?: PushManager };

const pushManager = (): PushManager | undefined => (window as unknown as WindowPush).pushManager;

/** Whether this is an iPhone or iPad page that isn't opened from the Home Screen, where Safari gives no push. */
function needsHomeScreen(): boolean {
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent);
  const standalone = (navigator as Navigator & { standalone?: boolean }).standalone === true;
  return ios && !standalone;
}

/** Where this browser stands: notifications on, off, refused, or what it needs first. */
export async function ringState(): Promise<RingState> {
  const manager = pushManager();
  if (!manager) return needsHomeScreen() ? 'addToHomeScreen' : 'unsupported';
  if (typeof Notification !== 'undefined' && Notification.permission === 'denied') return 'denied';
  return (await manager.getSubscription().catch(() => null)) ? 'on' : 'off';
}

/** What the page says for each state but `off`, where it shows the button instead. */
export const RING_SAID: Record<Exclude<RingState, 'off'>, string> = {
  on: 'Quail rings this device when it needs you, and a tap opens this page.',
  denied: 'Notifications from quail are turned off for this site. Allow them in Settings, then come back.',
  addToHomeScreen:
    'Open quail.fly in Safari, press Share, then Add to Home Screen. Open it from there and press Allow notifications.',
  unsupported: "This browser can't get quail's notifications. On the iPhone, add quail to the Home Screen.",
};

/**
 * Asks the browser for notifications and gives the subscription to the server, which rings it once to know it is
 * reached. Resolves with the sentence to show; throws the server's or the browser's refusal.
 */
export async function allowNotifications(): Promise<string> {
  const manager = pushManager();
  if (!manager) throw new Error(RING_SAID.unsupported);
  const res = await fetch('/api/push/key', { credentials: 'same-origin' });
  const { key } = (await res.json().catch(() => ({}))) as { key?: string };
  if (!res.ok || !key) throw new Error('Quail on the web gave no key for notifications. Try again.');
  const subscription = await manager.subscribe({ userVisibleOnly: true, applicationServerKey: fromB64url(key) });
  const given = await fetch('/api/push/subscribe', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ subscription: subscription.toJSON() }),
  });
  const reply = (await given.json().catch(() => ({}))) as { error?: string; reached?: boolean };
  if (!given.ok) {
    await subscription.unsubscribe().catch(() => false);
    throw new Error(reply.error ?? `The server answered ${given.status}.`);
  }
  return reply.reached
    ? 'Notifications are on. Quail rang this device once to check.'
    : 'Notifications are on, but the first one did not get through. Try again later.';
}
