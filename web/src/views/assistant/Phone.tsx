import { Button } from '@astryxdesign/core/Button';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Heading } from '@astryxdesign/core/Heading';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { type MouseEvent as ReactMouseEvent, type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import type { PhoneAnswer } from '../../../../src/doorbell/types';
import { inOneLine } from '../../../../src/util/text';
import { pressedInSight } from '../../approval';
import { foldedBody, goesOutAt } from '../../assistant';
import {
  allowNotifications,
  type DoorbellList,
  heardSaid,
  NOTHING_WAITS,
  type PhoneButton,
  type PhoneCard,
  phoneButtons,
  RING_SAID,
  type RingState,
  readDoorbell,
  ringState,
  sendAnswer,
  signedBy,
} from '../../doorbell';
import { InOrder } from '../../inorder';
import { useBackInView } from '../page';
import { ButtonRow } from './ButtonRow';
import { Shown } from './Cards';

/**
 * The Assistant page on quail web when the assistant is on the Mac: what the Mac posted through the doorbell (core
 * 12.6), and nothing of the server's own. Each card is drawn whole, as on the Mac, since a yes is to all of it. Yes and
 * a reply are signed with the passkey on that press; No, Stop, Put away and Pause need the sign-in alone. Below: whether
 * quail rings this device.
 */

/** How often the page reads the list again while it is in sight. */
const READ_EVERY_MS = 30_000;

/** The doorbell's list, read when the page opens, every 30 seconds in sight, and when it comes back into view. */
export function usePhone(enabled: boolean): { list?: DoorbellList; reload: () => void } {
  const [list, setList] = useState<DoorbellList>();
  const reload = useCallback(() => {
    if (!enabled) return;
    void readDoorbell().then(setList);
  }, [enabled]);
  useEffect(() => {
    reload();
    if (!enabled) return undefined;
    const timer = setInterval(() => {
      if (document.visibilityState !== 'hidden') reload();
    }, READ_EVERY_MS);
    return () => clearInterval(timer);
  }, [enabled, reload]);
  useBackInView(reload);
  return { list, reload };
}

/** Whether the phone's part is worth showing: the Mac posted something, was heard, or the engine has no assistant. */
export const showsPhone = (list: DoorbellList | undefined, engineOn: boolean | undefined): list is DoorbellList =>
  list !== undefined && (list.cards.length > 0 || list.heard !== undefined || engineOn === false);

/** The time a card was drawn, and whether a press came after the owner could see it, as on the Mac's cards. */
function useInSight(): (e: ReactMouseEvent) => boolean {
  const drawnAt = useRef(performance.now());
  return useCallback((e: ReactMouseEvent) => !(e.detail > 1) && pressedInSight(e, drawnAt.current), []);
}

const refusalOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Sends one answer and says what came of it; a second press while one is out does nothing. */
function useSend(say: (text: string) => void, reload: () => void) {
  const [pending, setPending] = useState(false);
  const [told, setTold] = useState<string>();
  const out = useRef(false);
  const send = useCallback(
    async (make: () => Promise<PhoneAnswer>) => {
      if (out.current) return;
      out.current = true;
      setPending(true);
      try {
        const text = await sendAnswer(await make());
        setTold(text);
        say(text);
        reload();
      } catch (e) {
        setTold(refusalOf(e));
        say(refusalOf(e));
      } finally {
        out.current = false;
        setPending(false);
      }
    },
    [say, reload],
  );
  return { pending, told, send };
}

const Line = ({ text, className = 'assistant-line' }: { text?: string; className?: string }): ReactNode =>
  text ? (
    <p className={className}>
      <InOrder text={inOneLine(text)} />
    </p>
  ) : null;

/** One card the Mac posted, with its buttons. */
function PhoneCardView({
  card,
  now,
  say,
  reload,
}: {
  card: PhoneCard;
  now: number;
  say: (text: string) => void;
  reload: () => void;
}): ReactNode {
  const [opened, setOpened] = useState(false);
  const inSight = useInSight();
  const { pending, told, send } = useSend(say, reload);
  const title = inOneLine(card.shown.title);
  const folded = !opened && card.shown.body !== undefined && foldedBody(card.shown.body).folded;
  const press = (button: PhoneButton, e: ReactMouseEvent) => {
    if (!inSight(e)) return;
    void send(async () =>
      button.say === 'yes'
        ? { name: card.name, say: 'yes', signed: await signedBy(card, 'yes') }
        : { name: card.name, say: button.say },
    );
  };
  if (card.what === 'question') return <PhoneQuestion card={card} say={say} reload={reload} />;
  return (
    <section className="assistant-card" data-state={card.what} aria-label={title}>
      <Heading level={3}>
        <InOrder text={title} />
      </Heading>
      <Shown shown={card.shown} opened={opened} onOpen={() => setOpened(true)} />
      {card.what === 'held' && <Line text={goesOutAt(card.due, now)} className="assistant-countdown" />}
      {card.why && <Line text={card.what === 'waiting' ? `Quail asks because: ${card.why}` : card.why} />}
      {card.because.length > 0 && <Line text={`Because of: ${card.because.join('; ')}`} />}
      <ButtonRow>
        {phoneButtons(card).map((button) => (
          <Button
            key={button.say}
            variant={button.rank}
            size="sm"
            label={button.label}
            aria-label={`${button.label}: ${title}`}
            isDisabled={pending || (folded && button.say === 'yes')}
            onClick={(e) => press(button, e)}
          />
        ))}
      </ButtonRow>
      <p className="assistant-told" role="status">
        {told && <InOrder text={inOneLine(told)} />}
      </p>
    </section>
  );
}

/** A question a run on the Mac asked: answered by a choice or in words, signed with the passkey either way. */
function PhoneQuestion({
  card,
  say,
  reload,
}: {
  card: PhoneCard;
  say: (text: string) => void;
  reload: () => void;
}): ReactNode {
  const [text, setText] = useState('');
  const inSight = useInSight();
  const { pending, told, send } = useSend(say, reload);
  const reply = (words: string, e: ReactMouseEvent) => {
    if (!inSight(e) || !words.trim()) return;
    void send(async () => ({
      name: card.name,
      say: 'reply',
      text: words,
      signed: await signedBy(card, 'reply', words),
    }));
  };
  const choices = card.choices ?? [];
  return (
    <section className="assistant-card" data-state="question" aria-label="Quail asks">
      <p className="assistant-question">
        <InOrder text={`Quail asks: ${inOneLine(card.shown.title)}`} />
      </p>
      {card.because.length > 0 && <Line text={`Because of: ${card.because.join('; ')}`} />}
      {choices.length > 0 ? (
        <ButtonRow>
          {choices.map((choice, i) => (
            // By place: a question's choices never change.
            <Button
              key={i}
              variant="secondary"
              size="sm"
              label={inOneLine(choice)}
              isDisabled={pending}
              onClick={(e) => reply(choice, e)}
            />
          ))}
        </ButtonRow>
      ) : (
        <div className="assistant-reply">
          <TextInput label="Your answer" value={text} onChange={setText} isDisabled={pending} />
          <Button
            variant="primary"
            size="sm"
            label="Send"
            isDisabled={pending || !text.trim()}
            onClick={(e) => reply(text, e)}
          />
        </div>
      )}
      <ButtonRow>
        <Button
          variant="secondary"
          size="sm"
          label="No"
          aria-label="No: Quail asks"
          isDisabled={pending}
          onClick={(e) => {
            if (inSight(e)) void send(async () => ({ name: card.name, say: 'no' }));
          }}
        />
      </ButtonRow>
      <p className="assistant-told" role="status">
        {told && <InOrder text={inOneLine(told)} />}
      </p>
    </section>
  );
}

/** Whether quail rings this device, and the button that turns it on. */
function Ring({ say }: { say: (text: string) => void }): ReactNode {
  const [state, setState] = useState<RingState>();
  const [pending, setPending] = useState(false);
  useEffect(() => {
    void ringState()
      .then(setState)
      .catch(() => setState('unsupported'));
  }, []);
  if (!state) return null;
  const allow = async () => {
    setPending(true);
    try {
      say(await allowNotifications());
      setState(await ringState());
    } catch (e) {
      say(refusalOf(e));
    } finally {
      setPending(false);
    }
  };
  return (
    <section className="assistant-part" aria-label="Notifications">
      <Heading level={2}>Notifications</Heading>
      {state === 'off' ? (
        <>
          <Text>Quail can ring this device when your Mac needs an answer and you are away from it.</Text>
          <ButtonRow>
            <Button
              variant="primary"
              size="sm"
              label="Allow notifications"
              isDisabled={pending}
              onClick={() => void allow()}
            />
          </ButtonRow>
        </>
      ) : (
        <Text>{RING_SAID[state]}</Text>
      )}
    </section>
  );
}

/** The phone's part of the Assistant page: when the Mac was heard, Pause, the cards it posted, and notifications. */
export function Phone({
  list,
  say,
  reload,
}: {
  list: DoorbellList;
  say: (text: string) => void;
  reload: () => void;
}): ReactNode {
  const { pending, send } = useSend(say, reload);
  const cards = list.cards.filter((c) => c.until > list.now);
  return (
    <>
      <section className="assistant-part assistant-status" aria-label="Your Mac">
        <Text>{heardSaid(list)}</Text>
        <ButtonRow>
          <Button
            variant="secondary"
            size="sm"
            label="Pause the assistant"
            isDisabled={pending}
            onClick={() => void send(async () => ({ say: 'pause' }))}
          />
        </ButtonRow>
      </section>
      {cards.length > 0 ? (
        <section className="assistant-part" aria-label="Waiting for you">
          <Heading level={2}>Waiting for you</Heading>
          {cards.map((card) => (
            // A new posting of a card is another card: it is read again from its first line.
            <PhoneCardView
              key={`${card.name}:${card.nonce ?? ''}`}
              card={card}
              now={list.now}
              say={say}
              reload={reload}
            />
          ))}
        </section>
      ) : (
        <EmptyState title={NOTHING_WAITS} headingLevel={2} />
      )}
      <Ring say={say} />
    </>
  );
}
