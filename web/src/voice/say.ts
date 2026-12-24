import { getReadAloud, setReadAloud } from './readaloud';

/** What /say needs of the page it was typed on. */
export interface SayPage {
  /** The engine offers voice, so this page can speak (useVoiceAvailable). */
  voice: boolean;
  /** Silences what is being read aloud, as Escape does. */
  hush: () => void;
}

/**
 * The argument of a typed `/say`, or undefined for any other line. The page carries the command out itself: "Read
 * answers aloud" is this device's own switch, which the engine neither has nor sees, and no other device may change.
 */
export function sayArg(line: string): string | undefined {
  const [word, ...rest] = line.trim().split(/\s+/);
  return word === '/say' ? rest.join(' ') : undefined;
}

/**
 * /say on this page, with the terminal's arguments: on and off set the switch Settings ▸ Voice shows, alone it
 * toggles, stop silences one answer. Returns what to tell the owner; nothing after a stop, which is heard. Turned on
 * where quail can't speak it would do nothing, so it stays off and the answer says where to look.
 */
export function sayHere(arg: string, page: SayPage): string | undefined {
  const on = getReadAloud();
  if (arg === 'stop') {
    page.hush();
    return undefined;
  }
  if (arg !== '' && arg !== 'on' && arg !== 'off') return 'Usage: /say [on|off|stop]';
  const want = arg === '' ? !on : arg === 'on';
  if (want && !page.voice)
    return "Quail can't speak yet, so nothing was turned on. Health, under the gear, says what the voice needs.";
  if (want === on)
    return on
      ? 'Answers are already read aloud on this device. /say off turns it off.'
      : 'Reading answers aloud is already off on this device.';
  setReadAloud(want);
  if (want) return 'Finished answers are now read aloud on this device. /say stop silences one, /say turns it off.';
  page.hush();
  return 'Answers are no longer read aloud on this device, except in Talk.';
}
