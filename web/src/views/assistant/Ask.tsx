import { Button } from '@astryxdesign/core/Button';
import { type MouseEvent as ReactMouseEvent, type ReactNode, useCallback, useRef, useState } from 'react';
import type { AssistantTold } from '../../../../src/engine/protocol/results';
import { inOneLine } from '../../../../src/util/text';
import { pressedInSight } from '../../approval';
import { InOrder } from '../../inorder';
import { ButtonRow } from './ButtonRow';
import { type CardContext, SaidLines } from './Cards';

/**
 * What the parts of the Assistant page below the cards share: a press sent to the engine with what came of it, and Allow,
 * which gives a standing yes only once its whole sentence was in sight (spec-autonomy 5.1). Security-sensitive: a press
 * that lands as what it answers appears, or the rest of a double click, does nothing, and the sentence that goes back
 * is the one on the page, which the engine compares with its own.
 */

/** What the engine last said of a press in one place of the page. */
export interface Asked {
  /** Which of the place's buttons it was. */
  what: string;
  text: string;
  /** What the owner has to read before the same press can do anything. It goes back with the next one. */
  said?: string;
  /** When it came, by the page's steady clock. */
  at: number;
  /** The engine refused it: nothing was done. */
  failed?: true;
}

const refusalOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * Sends the presses of one place of the page, one at a time: a second press while one is out does nothing. What came of
 * the last stays there, and is said for the whole page too unless `quiet`.
 */
export function useAsk(ctx: Pick<CardContext, 'say'>) {
  const [told, setTold] = useState<Asked>();
  const [pending, setPending] = useState(false);
  const out = useRef(false);
  const send = useCallback(
    async (what: string, ask: () => Promise<AssistantTold>, quiet = false): Promise<AssistantTold | undefined> => {
      if (out.current) return undefined;
      out.current = true;
      setPending(true);
      try {
        const answer = await ask();
        setTold({
          what,
          text: answer.text,
          at: performance.now(),
          ...(answer.said !== undefined && { said: answer.said }),
        });
        if (!quiet) ctx.say(answer.text);
        return answer;
      } catch (e) {
        setTold({ what, text: refusalOf(e), at: performance.now(), failed: true });
        ctx.say(refusalOf(e));
        return undefined;
      } finally {
        out.current = false;
        setPending(false);
      }
    },
    [ctx],
  );
  return { told, pending, send };
}

/** When `text` came into sight, by the page's steady clock, and again each time it changes. */
export function useShownAt(text: string | undefined): number {
  const shown = useRef({ text, at: performance.now() });
  if (shown.current.text !== text) shown.current = { text, at: performance.now() };
  return shown.current.at;
}

/** Whether a press counts: no part of a double click, and not before what it answers could be read. */
export const pressCounts = (e: ReactMouseEvent, shownAt: number): boolean =>
  !(e.detail > 1) && pressedInSight(e, shownAt);

/** What the engine said of the last press here, read out as it comes. */
export function AskedLine({ told }: { told?: Asked }): ReactNode {
  return (
    <p className="assistant-told" role="status" data-failed={told?.failed ? '' : undefined}>
      {told && <InOrder text={inOneLine(told.text)} />}
    </p>
  );
}

/** What Allow says when the engine has another sentence than the one that was in sight: nothing was given. */
export const READ_IT_AGAIN = 'What you would allow has changed. Read it, then press Allow again.';

/**
 * Allow, with the sentence of all it gives above it, a line for each standing yes: never in a tooltip, and never the
 * default of a key. `sentence` is what the view says it gives; without one, as for one that ended, the first press asks
 * the engine for it and gives nothing. Whatever the engine says to read instead takes its place, and a press counts only
 * once that is in sight. In Quail on the Mac alone: the engine refuses a standing yes from anywhere else.
 */
export function AllowSentence({
  sentence,
  label = 'Allow',
  about,
  ask,
  ctx,
  more,
  after,
}: {
  sentence?: string;
  /** The button before there is a sentence to read. */
  label?: string;
  /** What it is about, so a screen reader hears it with the button. */
  about: string;
  ask: (said: string | undefined) => Promise<AssistantTold>;
  ctx: Pick<CardContext, 'say'>;
  /** Buttons of the same row after Allow. */
  more?: ReactNode;
  /** Lines under the sentence, such as what still asks. */
  after?: ReactNode;
}): ReactNode {
  const { told, pending, send } = useAsk(ctx);
  const asked = told?.said;
  const shown = asked ?? sentence;
  const shownAt = Math.max(useShownAt(shown), asked === undefined ? 0 : (told?.at ?? 0));
  const press = (e: ReactMouseEvent) => {
    if (!pressCounts(e, shownAt)) return;
    // Nothing to read yet: the engine's answer is the sentence, and nothing for the whole page to hear.
    void send('allow', () => ask(shown), shown === undefined);
  };
  const changed = asked !== undefined && sentence !== undefined;
  return (
    <div className="assistant-allow">
      {shown !== undefined && (
        <p className="assistant-offer">
          <SaidLines text={shown} />
        </p>
      )}
      {after}
      <ButtonRow>
        <Button
          variant="primary"
          size="sm"
          label={shown === undefined ? label : 'Allow'}
          aria-label={`${shown === undefined ? label : 'Allow'}: ${about}`}
          isDisabled={pending}
          onClick={press}
        />
        {more}
      </ButtonRow>
      {told && (asked === undefined || changed) && (
        <AskedLine told={asked === undefined ? told : { ...told, text: READ_IT_AGAIN }} />
      )}
    </div>
  );
}
