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

/** What a message for a turn on `pins` is readied against (readyMessage): its pictures go to the model they name. */
export const readyOn = ({ cwd, config, settings, model }: ReadySession, pins?: TurnPins): ReadySession => ({
  cwd,
  config,
  settings,
  model: pins?.model ?? model,
});

/**
 * Give the session what `pins` names for one turn, and return what puts the conversation's own back when that turn is
 * over. A model without a level gets the one it starts at, as after /model: the conversation's was chosen for another.
 * The session knows the turn is a command's meanwhile: its saves go on naming the conversation's model
 * (Session.ownModel), and the message is stored with the pins, so that quail knows where the conversation has been sent.
 */
export function pinForTurn(
  s: Pick<Session, 'model' | 'think' | 'config' | 'mode' | 'pins' | 'awayFrom'>,
  pins: TurnPins,
): () => void {
  const { model, think } = s;
  s.pins = readPins(pins);
  if (pins.model) {
    s.awayFrom = model;
    s.model = pins.model;
  }
  const on = routeModel(s.config, s.model);
  if (pins.think !== undefined) s.think = thinkAsAsked(s.config, on, s.mode, pins.think);
  else if (pins.model) s.think = thinkOf(startingLevel(s.config, on, s.mode));
  const pinned = s.think;
  return () => {
    s.pins = undefined;
    // A level the owner picked meanwhile stays, unless it was for the command's model.
    if (pins.model || s.think === pinned) s.think = think;
    if (!pins.model) return;
    s.model = model;
    s.awayFrom = undefined;
  };
}
