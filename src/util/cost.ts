/**
 * What requests to a hosted model cost, and how that is written. Pure: no Ink, React or node: imports, so the browser
 * bundle can take it. Only a cost that a provider reported is ever counted; quail works none out from a price list.
 */

/** What one or more model requests cost, as far as their providers said. Empty for a model on this machine. */
export interface RequestCost {
  /** US$, as reported; 0 for a free model. Absent when nothing was reported. */
  costUsd?: number;
  /** A hosted provider did not say what some of it cost, so costUsd, when there is one, is the least it was. */
  costUnknown?: true;
}

/** What one request cost, and how long it waited for its model to load, when the server had to (RequestMetrics). */
export interface PaidRequest extends RequestCost {
  loadMs?: number;
  reloaded?: boolean;
}

/** Is told what a request to `model` cost, for a caller that counts it. */
export type Paid = (cost: PaidRequest, model: string) => void;

/** Under this a cost is only said to be under it, and a cost that is "at least" that says nothing. */
const LEAST_SHOWN = 0.0001;
const ONE_CENT = 0.01;

/** Built once: toLocaleString builds a formatter each time, for every finished turn on each render of the page. */
const WITH_CENTS = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** `v` as a cost in US$; undefined for what can't be one, as a provider's reply or a frame may hold anything. */
export const readUsd = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;

/** What requests cost together. A value that is no cost counts as none reported. */
export function sumCosts(costs: readonly RequestCost[]): RequestCost {
  const reported = costs.map((c) => readUsd(c.costUsd)).filter((usd) => usd !== undefined);
  return {
    ...(reported.length ? { costUsd: reported.reduce((a, usd) => a + usd, 0) } : {}),
    ...(costs.some((c) => c.costUnknown) ? { costUnknown: true } : {}),
  };
}

/** US$ as text: two decimals from a cent up, two significant digits below ("$0.0042"), never an exponent. */
export function formatUsd(usd: number): string {
  if (usd > 0 && usd < LEAST_SHOWN) return `under $${LEAST_SHOWN}`;
  // Rounded first, so that 0.00996 is "$0.01" and not "$0.010".
  const inCents = usd === 0 || Number(usd.toPrecision(2)) >= ONE_CENT;
  return `$${inCents ? WITH_CENTS.format(usd) : usd.toPrecision(2)}`;
}

/** A cost as text: "$0.0042", or "at least $0.0042" when some of it is unknown. Undefined when there is none to say. */
export function costText({ costUsd, costUnknown }: RequestCost): string | undefined {
  if (costUsd === undefined) return undefined;
  if (!costUnknown) return formatUsd(costUsd);
  return costUsd < LEAST_SHOWN ? undefined : `at least ${formatUsd(costUsd)}`;
}
