import { Button } from '@astryxdesign/core/Button';
import { Heading } from '@astryxdesign/core/Heading';
import { TextInput } from '@astryxdesign/core/TextInput';
import { type MouseEvent as ReactMouseEvent, type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import type { EffectView } from '../../../../src/interaction/assistant';
import { inOneLine } from '../../../../src/util/text';
import { pressedInSight } from '../../approval';
import { byDay, type CardButton, cardButtons, clockOf, groupedByRun, undoAllSaid, undoable } from '../../assistant';
import { assistantClient } from '../../assistantclient';
import { InOrder } from '../../inorder';
import { receiptLine } from '../../receipts';
import { parseRoute, routePath } from '../../router';
import { ButtonRow } from './ButtonRow';
import { CardButtons, type CardContext, pressed, SaidLines, Shown } from './Cards';

/**
 * What quail did, by day, the newest first: each receipt with who said yes, the time and what can still be done with it
 * (Undo, This was wrong, and in Quail on the Mac Let quail do this by itself), a search, and Undo all for the acts of
 * one run (spec-autonomy 7.5). The lines are receiptLine()'s, the same a conversation's rows say.
 */

/** The receipts, the newest first, with the rows read later put in over those read before. */
function merged(had: readonly EffectView[], fresh: readonly EffectView[]): EffectView[] {
  const byId = new Map(had.map((r) => [r.id, r]));
  for (const r of fresh) byId.set(r.id, r);
  return [...byId.values()].sort((a, b) => b.id - a.id);
}

/** The receipts a search gives, asked for again whenever the view's rev moves on: an Undo elsewhere shows here too. */
function useReceiptList(ctx: CardContext, rev: number, find: string) {
  const [rows, setRows] = useState<EffectView[]>([]);
  const [more, setMore] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string>();
  const asked = useRef(0);
  const { request } = ctx;
  const ask = useCallback(
    async (o: { before?: number; ids?: number[] }) => {
      const nth = o.ids ? asked.current : ++asked.current;
      try {
        const got = await assistantClient.receipts(request, { ...o, ...(find && !o.ids && { find }) });
        // A newer search was asked for meanwhile: its answer is the one to show.
        if (nth !== asked.current) return;
        setRows((had) => merged(had, got.receipts));
        if (!o.ids) setMore(got.more === true);
        setError(undefined);
      } catch (e) {
        if (nth === asked.current) setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (nth === asked.current) setLoaded(true);
      }
    },
    [request, find],
  );
  // A new search starts from nothing; a new rev reads the first page again over what is there, so older pages stay.
  const shownFind = useRef(find);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `rev` is when to read them again.
  useEffect(() => {
    if (shownFind.current !== find) {
      shownFind.current = find;
      setRows([]);
      setLoaded(false);
    }
    void ask({});
  }, [rev, ask]);
  const older = () => {
    const last = rows.at(-1);
    if (last) void ask({ before: last.id });
  };
  const again = (ids: number[]) => ask({ ids });
  return { rows, more, loaded, error, older, again };
}

/** One receipt: what came of it, who said yes and when, what can be done with it, and opened, the whole card. */
function ReceiptRow({
  v,
  ctx,
  onDone,
}: {
  v: EffectView;
  ctx: CardContext;
  /** The row changed: read it again. */
  onDone: (id: number) => void;
}): ReactNode {
  const [open, setOpen] = useState(false);
  const [told, setTold] = useState<{ text: string; failed?: true }>();
  /** The sentence of a standing yes in sight, and since when: Allow counts only once it could be read. */
  const [asking, setAsking] = useState<{ said: string; at: number }>();
  const ask = (said: string) => setAsking({ said, at: performance.now() });
  const [pending, setPending] = useState(false);
  const drawnAt = useRef(performance.now());
  const line = receiptLine(v);
  const title = inOneLine(v.shown.title);
  const buttons = cardButtons(v, ctx.atTheMac);
  const send = async (button: CardButton, said?: string) => {
    if (button.press === 'change' || pending) return;
    setPending(true);
    try {
      const answer = await pressed(ctx.request, v, button.press, said === undefined ? {} : { said });
      setTold({ text: answer.text });
      ctx.say(answer.text);
      // Nothing was given yet: the owner reads the sentence as it is now, and presses Allow again.
      if (answer.said !== undefined && button.press === 'allow') ask(answer.said);
      else setAsking(undefined);
    } catch (e) {
      const text = e instanceof Error ? e.message : String(e);
      setTold({ text, failed: true });
      ctx.say(text);
    } finally {
      setPending(false);
      onDone(v.id);
    }
  };
  const press = (button: CardButton, e: ReactMouseEvent) => {
    if (e.detail > 1 || !pressedInSight(e, drawnAt.current)) return;
    // A standing yes is given only once its whole sentence is in sight.
    if (button.press === 'allow' && v.offer) ask(v.offer);
    else void send(button);
  };
  const how = v.sessionUid ? parseRoute(`/c/${v.sessionUid}`) : undefined;
  const cantUndo = v.state === 'done' && !v.can.includes('takeBack');
  const meta = [v.decided, clockOf(v.at), cantUndo ? "Can't be undone" : undefined].filter(Boolean).join(' · ');
  return (
    <li className="assistant-receipt" data-state={v.state}>
      <p className="assistant-receipt-line">
        {line.mark && <span aria-hidden="true">{`${line.mark} `}</span>}
        <InOrder text={line.text} />
      </p>
      <p className="assistant-receipt-meta">
        <InOrder text={inOneLine(meta)} />
      </p>
      <ButtonRow>
        <Button
          variant="ghost"
          size="sm"
          label={open ? 'Less' : 'More'}
          aria-label={`${open ? 'Less' : 'More'} about: ${title}`}
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        />
      </ButtonRow>
      <CardButtons
        buttons={buttons.filter((b) => !(asking && b.press === 'allow'))}
        folded={false}
        pending={pending}
        about={title}
        onPress={press}
      />
      {asking && (
        <div className="assistant-allow">
          <p className="assistant-offer">
            <SaidLines text={asking.said} />
          </p>
          {v.stillAsks && (
            <p className="assistant-offer">
              <InOrder text={inOneLine(v.stillAsks)} />
            </p>
          )}
          <ButtonRow>
            <Button
              variant="primary"
              size="sm"
              label="Allow"
              aria-label={`Allow: ${inOneLine(asking.said)}`}
              isDisabled={pending}
              onClick={(e) => {
                // Pressed as the sentence appeared, or the rest of a double click: no yes to what nobody read yet.
                if (e.detail > 1 || !pressedInSight(e, asking.at)) return;
                void send({ press: 'allow', label: 'Allow', rank: 'primary' }, asking.said);
              }}
            />
            <Button variant="secondary" size="sm" label="Not now" onClick={() => setAsking(undefined)} />
          </ButtonRow>
        </div>
      )}
      {open && (
        <div className="assistant-opened">
          <Heading level={4}>
            <InOrder text={title} />
          </Heading>
          <Shown shown={v.shown} opened onOpen={() => {}} />
          {v.because.length > 0 && (
            <p className="assistant-line">
              <InOrder text={inOneLine(`Because of: ${v.because.join('; ')}`)} />
            </p>
          )}
          {v.leftOut && (
            <p className="assistant-line">
              <InOrder text={inOneLine(v.leftOut)} />
            </p>
          )}
          {how?.page === 'conversation' && (
            <Button variant="ghost" size="sm" label="See how quail got here" href={routePath(how)} />
          )}
        </div>
      )}
      <p className="assistant-told" role="status" data-failed={told?.failed ? '' : undefined}>
        {told && <InOrder text={inOneLine(told.text)} />}
      </p>
    </li>
  );
}

/** Undo all for the acts of one run that can still be put back: each taken back, the newest first, then one sentence. */
function UndoAll({
  rows,
  ctx,
  onDone,
}: {
  rows: readonly EffectView[];
  ctx: CardContext;
  onDone: (ids: number[]) => void;
}): ReactNode {
  const [pending, setPending] = useState(false);
  const [told, setTold] = useState<string>();
  const back = undoable(rows);
  if (back.length < 2) return null;
  const run = async () => {
    setPending(true);
    const results: { put: boolean; text: string }[] = [];
    for (const v of back) {
      try {
        const { text } = await assistantClient.takeBack(ctx.request, { id: v.id });
        results.push({ put: true, text });
      } catch (e) {
        results.push({ put: false, text: e instanceof Error ? e.message : String(e) });
      }
    }
    const said = undoAllSaid(results);
    setTold(said);
    ctx.say(said);
    setPending(false);
    onDone(back.map((v) => v.id));
  };
  return (
    <div className="assistant-undo-all">
      <Button
        variant="secondary"
        size="sm"
        label={`Undo all ${back.length}`}
        isDisabled={pending}
        onClick={(e) => {
          if (!(e.detail > 1)) void run();
        }}
      />
      <p className="assistant-told" role="status">
        {told}
      </p>
    </div>
  );
}

/** What quail did, with its search and Show older. `rev`: the view's, so a change anywhere is read here too. */
export function Receipts({
  ctx,
  rev,
  onCount,
}: {
  ctx: CardContext;
  rev: number;
  /** How many receipts are shown, for the page to know whether it has nothing at all. */
  onCount?: (count: number, loaded: boolean) => void;
}): ReactNode {
  const [typed, setTyped] = useState('');
  const [find, setFind] = useState('');
  const list = useReceiptList(ctx, rev, find);
  const { rows, loaded } = list;
  useEffect(() => onCount?.(rows.length, loaded), [rows.length, loaded, onCount]);
  const searching = find !== '';
  if (!rows.length && !searching && !list.error) return null;
  const now = Date.now();
  return (
    <section className="assistant-part" aria-label="What quail did">
      <Heading level={2}>What quail did</Heading>
      <div className="assistant-search">
        <TextInput
          label="Search what quail did"
          isLabelHidden
          placeholder="Search what quail did"
          value={typed}
          onChange={(value) => {
            setTyped(value);
            if (!value.trim()) setFind('');
          }}
          onEnter={() => setFind(typed.trim())}
          hasClear
        />
      </div>
      {list.error && (
        <p className="assistant-told" role="alert">
          {list.error}
        </p>
      )}
      {searching && !rows.length && list.loaded && <p className="assistant-line">Nothing quail did has these words.</p>}
      {byDay(rows, now).map(({ day, rows: ofDay }) => (
        <div key={day} className="assistant-day">
          <Heading level={3}>{day}</Heading>
          {groupedByRun(ofDay).map((group) => (
            <div key={group[0].id} className="assistant-run">
              <ul className="assistant-receipts">
                {group.map((v) => (
                  <ReceiptRow key={v.id} v={v} ctx={ctx} onDone={(id) => void list.again([id])} />
                ))}
              </ul>
              <UndoAll rows={group} ctx={ctx} onDone={(ids) => void list.again(ids)} />
            </div>
          ))}
        </div>
      ))}
      {list.more && <Button variant="secondary" size="sm" label="Show older" onClick={list.older} />}
    </section>
  );
}
