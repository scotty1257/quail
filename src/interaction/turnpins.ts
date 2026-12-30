import type { ReadySession } from '../agent/ready';
import type { Session } from '../agent/session';
import { routeModel } from '../config';
import type { Think } from '../llm/backend';
import { isLevel, startingLevel, thinkAsAsked, thinkOf } from '../llm/thinklevels';

/** The model and thinking a custom command's file names for its own turn. */
export interface TurnPins {
  model?: string;
  think?: Think;
}

/** Pins read back from a saved message or queue, or undefined where there are none quail can read. */
export function readPins(value: unknown): TurnPins | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { model, think } = value as { model?: unknown; think?: unknown };
  const pins: TurnPins = {
    ...(typeof model === 'string' && model ? { model } : {}),
    ...(typeof think === 'boolean' || (isLevel(think) && think !== 'off') ? { think } : {}),
  };
  return Object.keys(pins).length ? pins : undefined;
}

/** What a turn's message is called in keptOn: one that goes on with a command's work runs on that command's model. */
export const turnOf = (steers: boolean | undefined): string => (steers ? 'This message' : 'This command');

/**
 * What stops a conversation going to another model (Session.sendsOutTo), as words after "this conversation": what it
 * read, with where that model runs, or what it holds that the owner keeps from that model (whyKept). `remedy` is what the
 * owner can do about it, as a sentence, where that isn't the setting for what was read.
 */
export type StaysFrom = { taint: string; place: string; remedy?: string } | { kept: string };

const SECRET_REMEDY = 'Set [permissions] askNetworkAfterSecrets = false to allow it, or /clear to start fresh.';

/** The same as a sentence that ends with what the owner can do about it. */
export const whyItStays = (named: string, out: StaysFrom): string =>
  'kept' in out
    ? `${out.kept}. Change that under Sharing to allow it, or /clear to start fresh.`
    : `${out.taint}, and ${named} runs ${out.place}. ${out.remedy ?? SECRET_REMEDY}`;

/** Why `who` runs on the conversation's model `own` and not on the one `named` for it (Session.sendsOutTo). */
export const keptOn = (who: string, own: string, named: string, out: StaysFrom): string =>
  `${who} runs on ${own}, not on ${named}: this conversation ${whyItStays(named, out)}`;

/**
 * `pins` as the conversation may follow them now: without their model once it holds something that may not leave for
 * that model's provider (Session.sendsOutTo), and then with why.
 */
function allowed(
  s: Pick<Session, 'model' | 'sendsOutTo'>,
  pins: TurnPins,
  who = turnOf(false),
): { pins: TurnPins; kept?: string } {
  const { model, think } = pins;
  const out = model ? s.sendsOutTo(model) : undefined;
  return model && out ? { pins: { think }, kept: keptOn(who, s.model, model, out) } : { pins };
}

/** What a message for a turn on `pins` is readied against (readyMessage): its pictures go to the model it runs on. */
export function readyOn(s: ReadySession & Pick<Session, 'sendsOutTo'>, pins: TurnPins = {}): ReadySession {
  const { cwd, config, tools } = s;
  const { pins: on, kept } = allowed(s, pins);
  return {
    cwd,
    config,
    tools,
    // Asked of the session each time: retrySettings can bring the project's rules back.
    get settings() {
      return s.settings;
    },
    retrySettings: () => s.retrySettings(),
    model: on.model ?? s.model,
    kept,
  };
}

/**
 * Give the session what a command's file names for one turn. `unpin` puts the conversation's own back when that turn is
 * over. A conversation that may not go to the model stays on its own, and `kept` tells the owner why; that is decided
 * here, when the turn starts, because the command may have waited in the queue while a secret was read. The session
 * decides it again with the turn's message at hand, and may take the model back then (Session.leavesPinned).
 *
 * A model without a level gets the one it starts at, as after /model: the conversation's was chosen for another. The
 * session knows the turn is a command's meanwhile: its saves go on naming the conversation's model (Session.ownModel),
 * and the message is stored with the pins, so that quail knows where the conversation has been sent.
 */
export function pinForTurn(
  s: Pick<Session, 'model' | 'think' | 'config' | 'mode' | 'pins' | 'awayFrom' | 'unpin' | 'sendsOutTo'>,
  named: TurnPins,
  who?: string,
): { unpin: () => void; kept?: string } {
  const { model, think } = s;
  const { pins, kept } = allowed(s, named, who);
  s.pins = readPins(pins);
  if (pins.model) {
    s.awayFrom = model;
    s.model = pins.model;
  }
  const on = routeModel(s.config, s.model);
  if (pins.think !== undefined) s.think = thinkAsAsked(s.config, on, s.mode, pins.think);
  else if (pins.model) s.think = thinkOf(startingLevel(s.config, on, s.mode));
  const pinned = s.think;
  s.unpin = () => {
    s.unpin = undefined;
    s.pins = undefined;
    // A level the owner picked meanwhile stays, unless it was for the command's model.
    if (pins.model || s.think === pinned) s.think = think;
    if (!pins.model) return;
    s.model = model;
    s.awayFrom = undefined;
  };
  return { unpin: () => s.unpin?.(), kept };
}
