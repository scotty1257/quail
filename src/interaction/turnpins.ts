import type { Session } from '../agent/session';

/** The model and thinking a custom command's file names for its own turn. */
export interface TurnPins {
  model?: string;
  think?: boolean;
}

/**
 * Give the session what `pins` names for one turn, and return what puts the conversation's own back when that turn is
 * over. The conversation is saved again then: the turn's saves recorded the command's model, and a conversation
 * reopened from one of those would come up on it.
 */
export function pinForTurn(s: Pick<Session, 'model' | 'think' | 'save'>, pins: TurnPins): () => void {
  const { model, think } = s;
  if (pins.model) s.model = pins.model;
  if (pins.think !== undefined) s.think = pins.think;
  return () => {
    // A level the owner picked meanwhile stays, unless it was for the command's model.
    if (pins.model || s.think === pins.think) s.think = think;
    if (!pins.model) return;
    s.model = model;
    s.save();
  };
}
