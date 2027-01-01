import { Button } from '@astryxdesign/core/Button';
import { Heading } from '@astryxdesign/core/Heading';
import { TextInput } from '@astryxdesign/core/TextInput';
import {
  Fragment,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react';
import type { AssistantTold } from '../../../../src/engine/protocol/results';
import type { EffectView, QuestionView } from '../../../../src/interaction/assistant';
import { inOneLine } from '../../../../src/util/text';
import { pressedInSight, shownFile } from '../../approval';
import {
  type CardButton,
  type CardPress,
  cardButtons,
  countdown,
  engineNow,
  foldedBody,
  goesOutAt,
  momentSaid,
  SAYS_YES,
  settleAsks,
  ticks,
} from '../../assistant';
import { assistantClient } from '../../assistantclient';
import { InOrder } from '../../inorder';
import { ShowInFinder } from '../ApprovalCard';
import type { Request } from '../page';
import { ButtonRow } from './ButtonRow';
import { EditFields } from './EditFields';

/**
 * The cards of the Assistant page: one that waits for an answer, one that waits for its time to go out, one that quail
 * can't tell was done, and a question of a run's (spec-autonomy 8.2). Security-sensitive: the owner says yes to what a
 * card shows, so all of it is drawn, as text nodes, and other people's words stand in a box of their own. Nothing here
 * is Markdown, a link or a picture, and no key of the window answers a card.
 */

/** What every card is given: how to ask the engine, where the owner is, and the line that says what came of a press. */
export interface CardContext {
  request: Request;
  /** In Quail on the Mac, where a standing yes may be given. A browser never offers one. */
  atTheMac: boolean;
  /** Says what came of a press for the whole page, where it stays when the card is gone. */
  say: (text: string) => void;
}

/** What a press on a card sends: the engine's sentence, ready to show, and what to read first when nothing was done. */
export function pressed(
  request: Request,
  v: EffectView,
  press: Exclude<CardPress, 'change'>,
  extra: { said?: string; edit?: Record<string, unknown> } = {},
): Promise<AssistantTold> {
  const card = { id: v.id, digest: v.digest, ...(v.why !== undefined && { why: v.why }) };
  const { id } = v;
  switch (press) {
    case 'yes':
      return assistantClient.answer(request, { ...card, answer: 'yes', ...(extra.edit && { edit: extra.edit }) });
    case 'fromNowOn':
      return assistantClient.answer(request, { ...card, answer: 'yes', fromNowOn: true, said: extra.said ?? v.offer });
    case 'no':
      return assistantClient.answer(request, { ...card, answer: 'no' });
    case 'stop':
    case 'undo':
      return assistantClient.takeBack(request, { id });
    case 'sendNow':
      return assistantClient.sendNow(request, { id });
    case 'settled':
    case 'notSettled':
      return assistantClient.settle(request, { id, happened: press === 'settled' });
    case 'wrong':
      return assistantClient.wrong(request, { id });
    case 'allow':
      return assistantClient.allow(request, { effect: id, said: extra.said ?? v.offer });
    case 'again':
      return assistantClient.again(request, { id });
  }
}

/** The engine's refusal as the sentence it is. */
const refusalOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * The time a card was drawn, and whether a press came after the owner could see it. A press that lands as a card appears
 * under the pointer, or the rest of a double click, says yes to nothing they read.
 */
function useInSight(): (e: ReactMouseEvent) => boolean {
  const drawnAt = useRef(performance.now());
  return useCallback((e: ReactMouseEvent) => !(e.detail > 1) && pressedInSight(e, drawnAt.current), []);
}

/** A card's own state: what the engine last said of it, and whether a press is out. */
interface Told {
  text: string;
  /** What the owner has to read before the same press can do anything: it goes back with the next one. */
  said?: string;
  press: CardPress;
  /** When it was drawn, by the page's steady clock: a press of the same button counts only once `said` was in sight. */
  at: number;
  /** The engine refused it: nothing was done. */
  failed?: true;
}

/** Sends a press and keeps what came of it on the card and on the page. A second press while one is out does nothing. */
function usePress(v: EffectView, ctx: CardContext) {
  const [told, setTold] = useState<Told>();
  const inSight = useInSight();
  const [pending, setPending] = useState(false);
  const out = useRef(false);
  const run = useCallback(
    async (press: Exclude<CardPress, 'change'>, extra: { edit?: Record<string, unknown> } = {}) => {
      if (out.current) return;
      out.current = true;
      setPending(true);
      // What the engine said to read first is what this press agrees to.
      const said = told?.press === press ? told.said : undefined;
      try {
        const answer = await pressed(ctx.request, v, press, { ...extra, ...(said !== undefined && { said }) });
        const at = performance.now();
        setTold({ text: answer.text, press, at, ...(answer.said !== undefined && { said: answer.said }) });
        ctx.say(answer.text);
      } catch (e) {
        setTold({ text: refusalOf(e), press, at: performance.now(), failed: true });
        ctx.say(refusalOf(e));
      } finally {
        out.current = false;
        setPending(false);
      }
    },
    [ctx, v, told],
  );
  /**
   * Whether a press counts: the card was in sight, and where the engine asked for a sentence to be read first, that
   * sentence was too. A new one starts the wait again.
   */
  const mayPress = (press: CardPress, e: ReactMouseEvent): boolean => {
    if (!inSight(e)) return false;
    return told?.said === undefined || told.press !== press || pressedInSight(e, told.at);
  };
  return { told, pending, run, mayPress };
}

/** A text of quail's that may have several lines, such as the sentences of a standing yes: a line per line. */
export function SaidLines({ text, className = 'assistant-said' }: { text: string; className?: string }): ReactNode {
  return (
    <span className={className}>
      {text.split('\n').map((line, i) => (
        // By place: the lines are the text, in its order.
        <span key={i} className="assistant-said-line">
          <InOrder text={inOneLine(line)} />
        </span>
      ))}
    </span>
  );
}

/** The lines of what would be done: its rows, the files that go with it, its whole text and how each file begins. */
export function Shown({
  shown,
  opened,
  onOpen,
}: {
  shown: EffectView['shown'];
  opened: boolean;
  onOpen: () => void;
}): ReactNode {
  const files = shown.files ?? [];
  const body = shown.body === undefined ? undefined : foldedBody(shown.body);
  const bodyId = useId();
  return (
    <div className="assistant-shown">
      {(shown.rows.length > 0 || files.length > 0) && (
        <dl className="assistant-rows">
          {shown.rows.map(({ label, value }, i) => (
            // By place: a card's rows never change or move.
            <Fragment key={i}>
              <dt>
                <InOrder text={inOneLine(label)} />
              </dt>
              <dd>
                <InOrder text={inOneLine(value)} />
              </dd>
            </Fragment>
          ))}
          {files.map((file, i) => (
            <Fragment key={`file-${i}`}>
              <dt>File</dt>
              <dd>
                <InOrder text={inOneLine(shownFile(file))} />
                <ShowInFinder path={file.path} />
              </dd>
            </Fragment>
          ))}
        </dl>
      )}
      {shown.body !== undefined && body && (
        <>
          <pre id={bodyId} className="assistant-body" data-folded={body.folded && !opened ? '' : undefined}>
            <InOrder text={shown.body} />
          </pre>
          {body.folded && !opened && (
            <Button
              variant="ghost"
              size="sm"
              label={`Show all ${body.lines} lines`}
              aria-expanded={false}
              aria-controls={bodyId}
              onClick={onOpen}
            />
          )}
        </>
      )}
      {files.map((file, i) =>
        file.start === undefined ? null : (
          <Fragment key={`start-${i}`}>
            <p className="assistant-line">
              The file <InOrder text={inOneLine(file.name)} /> begins:
            </p>
            <pre className="assistant-body">
              <InOrder text={file.start} />
            </pre>
          </Fragment>
        ),
      )}
    </div>
  );
}

/** Whether a card's text is folded, so that nothing says yes to it before it was opened. */
const isFolded = (v: EffectView, opened: boolean): boolean =>
  !opened && v.shown.body !== undefined && foldedBody(v.shown.body).folded;

/** A row of a card's buttons. The first is the card's answer; none is pressed by a key of the window. */
export function CardButtons({
  buttons,
  folded,
  pending,
  about,
  onPress,
}: {
  buttons: readonly CardButton[];
  folded: boolean;
  pending: boolean;
  /** The card's title, so a screen reader hears what each button is about. */
  about: string;
  onPress: (button: CardButton, e: ReactMouseEvent) => void;
}): ReactNode {
  if (!buttons.length) return null;
  return (
    <ButtonRow>
      {buttons.map((button) => (
        <Button
          key={button.press}
          variant={button.rank === 'primary' ? 'primary' : 'secondary'}
          size="sm"
          label={button.label}
          aria-label={`${button.label}: ${about}`}
          isDisabled={pending || (folded && SAYS_YES.has(button.press))}
          onClick={(e) => onPress(button, e)}
        />
      ))}
    </ButtonRow>
  );
}

/** A line of the card's own: what quail says about it. Nothing here is somebody else's words. */
const Line = ({ text, className = 'assistant-line' }: { text?: string; className?: string }): ReactNode =>
  text ? (
    <p className={className}>
      <InOrder text={inOneLine(text)} />
    </p>
  ) : null;

/** What the engine said of the last press on this card, read out as it comes. */
function ToldLine({ told }: { told?: Told }): ReactNode {
  return (
    <div className="assistant-told" role="status" data-failed={told?.failed ? '' : undefined}>
      {told && <InOrder text={inOneLine(told.text)} />}
      {told?.said && <SaidLines text={told.said} />}
    </div>
  );
}

/** The title of a card: quail's words, made by code, in one line. */
function CardTitle({ v }: { v: EffectView }): ReactNode {
  return (
    <Heading level={3}>
      <InOrder text={inOneLine(v.shown.title)} />
    </Heading>
  );
}

/**
 * A card that waits for the owner's answer, or one quail can't tell was done. Its buttons are those of core 16.4; the
 * sentence of the standing yes it can give stands under them, never in a tooltip, and only in Quail on the Mac.
 */
export function EffectCard({ v, ctx }: { v: EffectView; ctx: CardContext }): ReactNode {
  const [opened, setOpened] = useState(false);
  const [editing, setEditing] = useState(false);
  const { told, pending, run, mayPress } = usePress(v, ctx);
  const title = inOneLine(v.shown.title);
  const buttons = cardButtons(v, ctx.atTheMac);
  const folded = isFolded(v, opened);
  const grants = buttons.some((b) => b.press === 'fromNowOn');
  const press = (button: CardButton, e: ReactMouseEvent) => {
    if (!mayPress(button.press, e)) return;
    if (button.press === 'change') setEditing(true);
    else void run(button.press);
  };
  return (
    <section className="assistant-card" data-state={v.state} aria-label={title}>
      <CardTitle v={v} />
      <Shown shown={v.shown} opened={opened} onOpen={() => setOpened(true)} />
      {v.state === 'unknown' && <Line text={settleAsks(v.kind)} />}
      {v.why && <Line text={v.state === 'waiting' ? `Quail asks because: ${v.why}` : v.why} />}
      {v.because.length > 0 && <Line text={`Because of: ${v.because.join('; ')}`} />}
      <Line text={v.leftOut} />
      {editing && v.fields ? (
        <EditFields
          fields={v.fields}
          about={title}
          pending={pending}
          onDo={(edit) => run('yes', Object.keys(edit).length ? { edit } : {})}
          onBack={() => setEditing(false)}
        />
      ) : (
        <>
          {v.heed && <Line text={v.heed} className="assistant-heed" />}
          <CardButtons buttons={buttons} folded={folded} pending={pending} about={title} onPress={press} />
          {grants && v.offer && (
            <p className="assistant-offer">
              From now on: <SaidLines text={v.offer} />
            </p>
          )}
          {grants && <Line text={v.stillAsks} className="assistant-offer" />}
          {ctx.atTheMac && <Line text={v.noOffer} className="assistant-offer" />}
        </>
      )}
      <ToldLine told={told} />
    </section>
  );
}

/** The page's own clock, read again once a second while `active`: what has passed since the view came. */
function useTicking(active: boolean): number {
  const [at, setAt] = useState(() => performance.now());
  useEffect(() => {
    if (!active) return undefined;
    const timer = setInterval(() => setAt(performance.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return at;
}

/**
 * One that has the owner's yes, or a standing one, and waits for its time: the time left, counted by the engine's
 * clock, then Stop and Send now. Send now asks nothing more: the whole text is above it.
 */
export function HeldCard({
  v,
  ctx,
  viewNow,
  cameAt,
}: {
  v: EffectView;
  ctx: CardContext;
  /** AssistantView.now, and when that view came by the page's steady clock (performance.now()). */
  viewNow: number;
  cameAt: number;
}): ReactNode {
  const [opened, setOpened] = useState(false);
  const { told, pending, run, mayPress } = usePress(v, ctx);
  const ticking = ticks(v.due, viewNow + (performance.now() - cameAt));
  const at = useTicking(ticking);
  const left = countdown(v.due, viewNow, Math.max(at, cameAt) - cameAt);
  const title = inOneLine(v.shown.title);
  return (
    <section className="assistant-card" data-state={v.state} aria-label={title}>
      <CardTitle v={v} />
      <Shown shown={v.shown} opened={opened} onOpen={() => setOpened(true)} />
      <p className="assistant-countdown">
        {ticking ? (
          <>
            <span aria-hidden="true">{left}</span>
            <span className="sr-only">{goesOutAt(v.due, viewNow)}</span>
          </>
        ) : (
          left
        )}
      </p>
      <Line text={v.why} />
      <Line text={v.decided} />
      <CardButtons
        buttons={cardButtons(v, ctx.atTheMac)}
        folded={isFolded(v, opened)}
        pending={pending}
        about={title}
        onPress={(button, e) => {
          if (mayPress(button.press, e) && button.press !== 'change') void run(button.press);
        }}
      />
      <ToldLine told={told} />
    </section>
  );
}

/**
 * A question a run asked. A model wrote it after reading other people's words, so it never starts a line of quail's
 * own: "Quail asks: …". A choice is sent as it is shown; the engine decides how far a tapped one counts.
 */
export function QuestionCard({
  q,
  ctx,
  viewNow,
  cameAt,
}: {
  q: QuestionView;
  ctx: CardContext;
  /** AssistantView.now, and when that view came: the deadline is named by its day when it isn't today. */
  viewNow: number;
  cameAt: number;
}): ReactNode {
  const [answer, setAnswer] = useState('');
  const [told, setTold] = useState<string>();
  const [pending, setPending] = useState(false);
  const inSight = useInSight();
  const send = async (text: string) => {
    if (pending || !text.trim()) return;
    setPending(true);
    try {
      const { text: said } = await assistantClient.reply(ctx.request, { question: q.id, answer: text });
      setTold(said);
      ctx.say(said);
    } catch (e) {
      setTold(refusalOf(e));
      ctx.say(refusalOf(e));
    } finally {
      setPending(false);
    }
  };
  return (
    <section className="assistant-card" data-state="question" aria-label="Quail asks">
      <p className="assistant-question">
        <InOrder text={`Quail asks: ${inOneLine(q.text)}`} />
      </p>
      {q.because.length > 0 && <Line text={`Because of: ${q.because.join('; ')}`} />}
      {q.otherwise && (
        <Line text={`If you don't answer by ${momentSaid(q.until, engineNow(viewNow, cameAt))}: ${q.otherwise}`} />
      )}
      {q.choices.length > 0 ? (
        <ButtonRow>
          {q.choices.map((choice, i) => (
            <Button
              // By place: a question's choices never change.
              key={i}
              variant="secondary"
              size="sm"
              label={inOneLine(choice)}
              isDisabled={pending}
              onClick={(e) => {
                if (inSight(e)) void send(choice);
              }}
            />
          ))}
        </ButtonRow>
      ) : (
        <div className="assistant-reply">
          <TextInput label="Your answer" value={answer} onChange={setAnswer} isDisabled={pending} />
          <Button
            variant="primary"
            size="sm"
            label="Send"
            isDisabled={pending || !answer.trim()}
            onClick={(e) => {
              if (inSight(e)) void send(answer);
            }}
          />
        </div>
      )}
      <p className="assistant-told" role="status">
        {told && <InOrder text={inOneLine(told)} />}
      </p>
    </section>
  );
}
