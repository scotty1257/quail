import type { Session } from '../agent/session';
import { routeModel } from '../config';
import type { Think } from '../llm/backend';
import { thinkAsAsked } from '../llm/thinklevels';

/** The model and thinking a custom command's file names for its own turn. */
export interface TurnPins {
  model?: string;
  think?: Think;
}

/**
 * Give the session what `pins` names for one turn, and return what puts the conversation's own back when that turn is
 * over. The conversation is saved again then: the turn's saves recorded the command's model, and a conversation
 * reopened from one of those would come up on it.
 */
export function pinForTurn(
  s: Pick<Session, 'model' | 'think' | 'save' | 'config' | 'mode'>,
  pins: TurnPins,
): () => void {
  const { model, think } = s;
  if (pins.model) s.model = pins.model;
  if (pins.think !== undefined) s.think = thinkAsAsked(s.config, routeModel(s.config, s.model), s.mode, pins.think);
  const pinned = s.think;
  return () => {
    // A level the owner picked meanwhile stays, unless it was for the command's model.
    if (pins.model || s.think === pinned) s.think = think;
    if (!pins.model) return;
    s.model = model;
    s.save();
  };
}
