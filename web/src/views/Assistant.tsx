import { Button } from '@astryxdesign/core/Button';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Heading } from '@astryxdesign/core/Heading';
import { Text } from '@astryxdesign/core/Text';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AssistantView } from '../../../src/interaction/assistant';
import { inOneLine } from '../../../src/util/text';
import {
  engineNow,
  groupedByRun,
  hasOpenRows,
  hasSpending,
  NOTHING_YET,
  pauseUntil,
  recordingSaid,
} from '../assistant';
import { assistantClient } from '../assistantclient';
import type { Connection } from '../connection';
import { InOrder } from '../inorder';
import { noteAssistant } from '../sidebar';
import { ButtonRow } from './assistant/ButtonRow';
import { type CardContext, EffectCard, HeldCard, QuestionCard } from './assistant/Cards';
import { Phone, showsPhone, usePhone } from './assistant/Phone';
import { Receipts } from './assistant/Receipts';
import { Setup } from './assistant/Setup';
import { LooksAt, Sharing, Spending } from './assistant/Sources';
import { Standing, standingCount } from './assistant/Standing';
import { LoadError, Loading, Page, type Request, ResultLine, useBackInView, useBackOnline } from './page';

/**
 * The Assistant page: what quail does by itself, and what it waits for (core 16.4, spec-autonomy 8.2). Its parts, each
 * left out while it has nothing: the state with Pause or Resume, what waits for the owner, what quail can't tell was
 * done, what goes out with the time left, and what it did, each with its Undo. A standing yes is given in Quail on the
 * Mac alone; a browser answers, stops, undoes and pauses. Below: what quail does by itself, what it looks at, what of
 * the owner's goes to which model, and what it spent; and setup, which Turn on the assistant opens in Quail on the Mac.
 * In a browser it also shows what the assistant on the Mac posted to quail web (the doorbell), and on quail web, where
 * the engine has no assistant of its own, only that.
 */

/** The connection as the page needs it: what changed about the assistant, and the link coming back. */
export type AssistantConnection = Pick<Connection, 'onAssistant' | 'onState'>;

/** The view, and when it came by the page's steady clock, which the countdowns count from. */
export interface Viewed {
  view?: AssistantView;
  /** performance.now() when `view` came. */
  cameAt: number;
  error?: string;
  reload: () => void;
}

/** Whether the page is out of sight, where a read can wait until it is back. A page that can't say is in sight. */
const isHidden = (): boolean => typeof document !== 'undefined' && document.visibilityState === 'hidden';

/**
 * The page's view: read when it opens, again when an `assistant` frame brings a higher rev (so an Undo made in a chat
 * or in a terminal shows here), when the link is back, and when the page comes back into view, as after a sleep, which
 * also sets its countdowns right. While the page is hidden a new rev waits for it to be seen.
 */
export function useAssistant(request: Request, connection?: AssistantConnection): Viewed {
  const [state, setState] = useState<{ view?: AssistantView; cameAt: number; error?: string }>({ cameAt: 0 });
  const rev = useRef(-1);
  /** A read is out, and whether another was asked for meanwhile: that one starts when it ends. */
  const reading = useRef({ out: false, again: false });
  const stale = useRef(false);

  const read = useCallback(async () => {
    if (reading.current.out) {
      reading.current.again = true;
      return;
    }
    reading.current = { out: true, again: false };
    try {
      const { view } = await assistantClient.get(request);
      const cameAt = performance.now();
      rev.current = Math.max(rev.current, view.rev);
      noteAssistant(view.rev, view.waiting.length + view.questions.length, view.unknown.length);
      setState({ view, cameAt });
    } catch (e) {
      setState((was) => ({ ...was, error: e instanceof Error ? e.message : String(e) }));
    } finally {
      const { again } = reading.current;
      reading.current = { out: false, again: false };
      if (again) void read();
    }
  }, [request]);

  useEffect(() => {
    void read();
  }, [read]);

  useEffect(
    () =>
      connection?.onAssistant((frame) => {
        if (frame.rev <= rev.current) return;
        if (isHidden()) stale.current = true;
        else void read();
      }),
    [connection, read],
  );

  const onShow = useCallback(() => {
    stale.current = false;
    void read();
  }, [read]);
  useBackInView(onShow);
  useBackOnline(connection, onShow);
  return { ...state, reload: onShow };
}

/** What the first part says of an assistant that is off, in a browser, where it can't be turned on. */
export const TURN_ON_AT_THE_MAC = 'You can turn the assistant on in Quail on your Mac.';

/** The first part: the state in one sentence, what records, Pause or Resume, and Turn on the assistant while off. */
function StatusPart({
  view,
  cameAt,
  ctx,
  onSetUp,
}: {
  view: AssistantView;
  cameAt: number;
  ctx: CardContext;
  /** Opens setup; absent while it is open. */
  onSetUp?: () => void;
}): ReactNode {
  const [pending, setPending] = useState(false);
  const recording = recordingSaid(view.recording);
  const paused = view.state === 'paused' || view.recordsReplaced !== undefined;
  const canPause = view.on && (view.state === 'working' || view.state === 'starting');
  const run = async (ask: () => Promise<{ text: string }>) => {
    setPending(true);
    try {
      ctx.say((await ask()).text);
    } catch (e) {
      ctx.say(e instanceof Error ? e.message : String(e));
    } finally {
      setPending(false);
    }
  };
  const pause = (choice: Parameters<typeof pauseUntil>[0]) => {
    // By the engine's clock as it is now: the page may have been open for hours since the view came.
    const until = pauseUntil(choice, engineNow(view.now, cameAt));
    void run(() => assistantClient.pause(ctx.request, until === undefined ? {} : { until }));
  };
  return (
    <section className="assistant-part assistant-status" aria-label="Assistant">
      <Text>
        <InOrder text={inOneLine(view.status)} />
      </Text>
      {recording && (
        <p className="assistant-recording">
          <span className="assistant-recording-dot" aria-hidden="true" />
          {recording}
        </p>
      )}
      {!view.on && !ctx.atTheMac && <Text>{TURN_ON_AT_THE_MAC}</Text>}
      {!view.on && ctx.atTheMac && onSetUp && (
        <ButtonRow>
          <Button variant="primary" size="sm" label="Turn on the assistant" onClick={onSetUp} />
        </ButtonRow>
      )}
      {paused && view.on && (
        <ButtonRow>
          <Button
            variant="primary"
            size="sm"
            label="Resume"
            isDisabled={pending}
            onClick={() => void run(() => assistantClient.resume(ctx.request))}
          />
        </ButtonRow>
      )}
      {canPause && (
        <ButtonRow>
          <Button
            variant="secondary"
            size="sm"
            label="Pause for an hour"
            isDisabled={pending}
            onClick={() => pause('hour')}
          />
          <Button
            variant="secondary"
            size="sm"
            label="Pause until tomorrow"
            isDisabled={pending}
            onClick={() => pause('tomorrow')}
          />
          <Button
            variant="secondary"
            size="sm"
            label="Pause until I say"
            isDisabled={pending}
            onClick={() => pause('untilISay')}
          />
        </ButtonRow>
      )}
    </section>
  );
}

/** A part of the page under its heading; nothing at all while it has nothing in it. */
function Part({ title, count, children }: { title: string; count: number; children: ReactNode }): ReactNode {
  if (!count) return null;
  return (
    <section className="assistant-part" aria-label={title}>
      <Heading level={2}>{title}</Heading>
      {children}
    </section>
  );
}

/** The parts of the page that a view has, in the order of core 16.4. `reload` reads the view again. */
export function AssistantParts({
  view,
  cameAt,
  ctx,
  reload = () => {},
}: {
  view: AssistantView;
  cameAt: number;
  ctx: CardContext;
  reload?: () => void;
}): ReactNode {
  const [settingUp, setSettingUp] = useState(false);
  const setUp = ctx.atTheMac ? () => setSettingUp(true) : undefined;
  const now = engineNow(view.now, cameAt);
  const [receipts, setReceipts] = useState({ count: 0, loaded: false });
  const onCount = useCallback((count: number, loaded: boolean) => setReceipts({ count, loaded }), []);
  const waiting = view.waiting.length + view.questions.length;
  const isEmpty = !hasOpenRows(view) && receipts.loaded && receipts.count === 0;
  return (
    <>
      <StatusPart view={view} cameAt={cameAt} ctx={ctx} onSetUp={settingUp ? undefined : setUp} />
      {settingUp && ctx.atTheMac && <Setup view={view} ctx={ctx} reload={reload} onClose={() => setSettingUp(false)} />}
      <Part title="Waiting for you" count={waiting}>
        {view.questions.map((q) => (
          <QuestionCard key={`question-${q.id}`} q={q} ctx={ctx} viewNow={view.now} cameAt={cameAt} />
        ))}
        {groupedByRun(view.waiting).map((group) => (
          <div key={group[0].id} className="assistant-run">
            {group.map((v) => (
              // A new version of a card is another card: it is read again from its first line.
              <EffectCard key={`${v.id}:${v.digest}`} v={v} ctx={ctx} />
            ))}
          </div>
        ))}
      </Part>
      <Part title="Did this happen?" count={view.unknown.length}>
        {view.unknown.map((v) => (
          <EffectCard key={`${v.id}:${v.digest}`} v={v} ctx={ctx} />
        ))}
      </Part>
      <Part title="Going out" count={view.held.length}>
        {view.held.map((v) => (
          <HeldCard key={`${v.id}:${v.digest}`} v={v} ctx={ctx} viewNow={view.now} cameAt={cameAt} />
        ))}
      </Part>
      <Receipts ctx={ctx} rev={view.rev} onCount={onCount} />
      {isEmpty && <EmptyState title={NOTHING_YET} headingLevel={2} />}
      <Part title="What it does by itself" count={standingCount(view, ctx.atTheMac)}>
        <Standing view={view} now={now} ctx={ctx} />
      </Part>
      <Part title="What it looks at" count={view.sources.length + view.outcomes.length}>
        <LooksAt view={view} now={now} ctx={ctx} onSetUp={settingUp ? undefined : setUp} />
      </Part>
      <Part title="Sharing" count={view.sources.length}>
        <Sharing view={view} ctx={ctx} />
      </Part>
      <Part title="Spending" count={hasSpending(view) ? 1 : 0}>
        <Spending view={view} />
      </Part>
    </>
  );
}

/** The page, for the engine this page talks to. `atTheMac`: it is Quail on the Mac, where a standing yes is given. */
export function AssistantPage({
  request,
  connection,
  atTheMac,
}: {
  request: Request;
  connection?: AssistantConnection;
  atTheMac: boolean;
}): ReactNode {
  const viewed = useAssistant(request, connection);
  // In a browser, quail web may hold what the assistant on the Mac posted through the doorbell (Phone.tsx).
  const phone = usePhone(!atTheMac);
  const [said, setSaid] = useState({ text: '', nth: 0 });
  const say = useCallback((text: string) => setSaid((was) => ({ text, nth: was.nth + 1 })), []);
  const ctx = useMemo<CardContext>(() => ({ request, atTheMac, say }), [request, atTheMac, say]);
  const onThePhone = showsPhone(phone.list, viewed.view?.on);
  // Where the engine here has no assistant, as on quail.fly, the Mac's cards are the page: its own would only say off.
  const engineParts = viewed.view && !(onThePhone && !viewed.view.on);
  return (
    <Page title="Assistant" page="assistant">
      <ResultLine text={said.text} nth={said.nth} />
      {onThePhone && phone.list && <Phone list={phone.list} say={say} reload={phone.reload} />}
      {!onThePhone && (
        <LoadError what="the assistant" error={viewed.view ? undefined : viewed.error} onRetry={viewed.reload} />
      )}
      {!viewed.view && !viewed.error && !onThePhone && <Loading text="Loading the assistant…" />}
      {engineParts && viewed.view && (
        <AssistantParts view={viewed.view} cameAt={viewed.cameAt} ctx={ctx} reload={viewed.reload} />
      )}
    </Page>
  );
}
