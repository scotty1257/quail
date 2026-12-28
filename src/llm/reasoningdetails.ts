/**
 * The reasoning a hosted model gets back with the conversation, as OpenRouter carries it: `reasoning_details`, a list
 * on a reply that goes back on the same reply unchanged. Claude signs its own and refuses one that was altered, so
 * quail only joins what was streamed in pieces, and otherwise reads as little of it as it can.
 */

/** One entry of the list. Each kind has fields of its own; what quail doesn't know of it goes back as it came. */
export type ReasoningDetail = Readonly<Record<string, unknown>> & { readonly type: string };

/** The reasoning a request carries, by the place in its messages of the reply it belongs to. */
export type SentReasoning = ReadonlyMap<number, readonly ReasoningDetail[]>;

const TEXT = 'reasoning.text';
const SUMMARY = 'reasoning.summary';
const ENCRYPTED = 'reasoning.encrypted';

const isTextOrNone = (v: unknown) => v === undefined || v === null || typeof v === 'string';
const isPlaceOrNone = (v: unknown) => v === undefined || v === null || Number.isSafeInteger(v);

/** Whether `v` is an entry quail can send: a kind it knows has the fields of that kind, and any other has a name. */
function isDetail(v: unknown): v is ReasoningDetail {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const d = v as Record<string, unknown>;
  if (typeof d.type !== 'string' || !d.type) return false;
  if (![TEXT, SUMMARY, ENCRYPTED].includes(d.type)) return true;
  if (!isTextOrNone(d.id) || !isTextOrNone(d.format) || !isPlaceOrNone(d.index)) return false;
  if (d.type === SUMMARY) return typeof d.summary === 'string';
  if (d.type === ENCRYPTED) return typeof d.data === 'string';
  return isTextOrNone(d.text) && isTextOrNone(d.signature) && (typeof d.text === 'string' || isSigned(d));
}

const isSigned = (d: Readonly<Record<string, unknown>>) => typeof d.signature === 'string' && d.signature !== '';

/**
 * A list of entries from a reply or a save; undefined when any of it can't be read. All or nothing: a model refuses its
 * reasoning when a part of it is missing. An empty list is one too: some models want it back on the reply that had it.
 */
export function readDetails(value: unknown): ReasoningDetail[] | undefined {
  return Array.isArray(value) && value.every(isDetail) ? value : undefined;
}

/** All the entries a request carries, in no order that matters. */
export const allDetails = (own: SentReasoning | undefined): ReasoningDetail[] => [...(own?.values() ?? [])].flat();

/**
 * Adds the entries of one streamed chunk to those before it, as OpenRouter's own SDK does: a text goes on until its
 * signature comes, which may be in a piece with no text. `index` doesn't tell which entry a piece belongs to: some
 * providers give every piece the same one. A piece that can't be read is added too, so that readDetails drops them all.
 */
export function joinDetails(joined: ReasoningDetail[], pieces: readonly unknown[]): void {
  for (const piece of pieces as readonly ReasoningDetail[]) {
    const longer = joinedPair(joined.at(-1), piece);
    if (longer) joined[joined.length - 1] = longer;
    else joined.push(piece);
  }
}

/** `piece` as the next part of `last`, or undefined when it starts an entry of its own. */
function joinedPair(last: ReasoningDetail | undefined, piece: ReasoningDetail): ReasoningDetail | undefined {
  if (!isDetail(last) || !isDetail(piece) || last.type !== piece.type) return undefined;
  if (last.type === SUMMARY) return filledFrom(piece, { ...last, summary: `${last.summary}${piece.summary}` });
  if (last.type !== TEXT || isSigned(last)) return undefined;
  return filledFrom(piece, { ...last, text: `${last.text ?? ''}${piece.text ?? ''}` });
}

/** `entry` with the fields it had no value for yet and `piece` has: a signature or a format can come late. */
function filledFrom(piece: ReasoningDetail, entry: ReasoningDetail): ReasoningDetail {
  const given = Object.entries(piece).filter(([key, value]) => (value ?? '') !== '' && (entry[key] ?? '') === '');
  return { ...entry, ...Object.fromEntries(given) };
}

/**
 * The entries a server takes back: Claude refuses a text of its own without its signature (a reply cut off in the
 * middle of it), and Gemini any text, which is only a summary for people beside the encrypted entries it reads. A text
 * without a format is taken for Claude's, as OpenRouter's own SDK does.
 */
export function sendableDetails(details: readonly ReasoningDetail[]): readonly ReasoningDetail[] {
  const isRefused = (d: ReasoningDetail) => {
    const format = typeof d.format === 'string' ? d.format : '';
    const isClaudes = !format || format.startsWith('anthropic');
    return d.type === TEXT && (format.startsWith('google-gemini') || (isClaudes && !isSigned(d)));
  };
  return details.some(isRefused) ? details.filter((d) => !isRefused(d)) : details;
}

/**
 * About how many characters of reasoning the entries hold, for estimates. A signature or an encrypted entry holds the
 * whole of it, where a text beside it may be a short version; base64 takes four characters for three.
 */
export function detailChars(details: readonly ReasoningDetail[]): number {
  const length = (v: unknown) => (typeof v === 'string' ? v.length : 0);
  const chars = (d: ReasoningDetail) =>
    Math.max(length(d.text) + length(d.summary), Math.round((length(d.signature) + length(d.data)) * 0.75));
  return details.reduce((sum, d) => sum + chars(d), 0);
}

/**
 * Whether an error is Claude's refusal of the reasoning sent back to it. `error` is the server's whole answer:
 * OpenRouter's own words are "Provider returned error", with the provider's beside them.
 */
export const refusesReasoning = (error: string): boolean =>
  /bound to a different conversation|invalid `?signature`? in `?(?:redacted_)?thinking`? block/i.test(error);
