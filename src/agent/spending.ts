import type { SpentOn } from '../interaction/turnstats';
import { type RequestCost, sumCosts } from '../util/cost';
import type { AgentEvent } from './events';

/**
 * What a turn has paid for beside the replies it kept, until an event has said so. A reply's own event says what that
 * reply cost; without this a subagent, the heavy model's advice, a summary or a dropped try would be paid for unseen.
 */
export class TurnSpending {
  private untold = new Map<SpentOn, RequestCost>();

  /** Adds what something cost. A request to a model on this machine has no cost and adds nothing. */
  add(on: SpentOn, cost: RequestCost) {
    if (cost.costUsd === undefined && !cost.costUnknown) return;
    this.untold.set(on, sumCosts([this.untold.get(on) ?? {}, cost]));
  }

  /** The events that say what was added since the last ones, one for each thing it went to. */
  *events(): Generator<AgentEvent> {
    const untold = [...this.untold];
    this.untold.clear();
    for (const [on, cost] of untold) yield { type: 'spent', on, ...cost };
  }
}
