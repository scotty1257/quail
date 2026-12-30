import { Button } from '@astryxdesign/core/Button';
import { Heading } from '@astryxdesign/core/Heading';
import { RadioList, RadioListItem } from '@astryxdesign/core/RadioList';
import { TextInput } from '@astryxdesign/core/TextInput';
import { type MouseEvent as ReactMouseEvent, type ReactNode, useState } from 'react';
import type { AssistantView, GrantView, OfferView, StarterView } from '../../../../src/interaction/assistant';
import { inOneLine } from '../../../../src/util/text';
import { endedSaid, grantLines, mayKeep, starterSaid } from '../../assistant';
import { assistantClient } from '../../assistantclient';
import { InOrder } from '../../inorder';
import { AllowSentence, AskedLine, pressCounts, useAsk, useShownAt } from './Ask';
import { ButtonRow } from './ButtonRow';
import { type CardContext, SaidLines } from './Cards';

/**
 * What quail does by itself (spec-autonomy 5 and 6, core 16.4 part 7): each standing yes with how far it is trusted,
 * End, Keep it near its end, and Go on when the owner often takes its acts back; those that ended lately, with Allow it
 * again; then the offers, and the starters with their place. Security-sensitive: Allow, Allow it again and Keep it give
 * standing authority, so they are in Quail on the Mac alone (`atTheMac`), and the engine refuses them from anywhere else
 * all the same. What only has quail do less (End, Not now, Go on) is there everywhere.
 */

/** A line of quail's own about a standing yes. */
const Line = ({ text, className = 'assistant-line' }: { text?: string; className?: string }): ReactNode =>
  text ? (
    <p className={className}>
      <InOrder text={inOneLine(text)} />
    </p>
  ) : null;

/** One button of a row that only has quail do less or keep on, pressed once the row was in sight. */
function Press({
  label,
  about,
  shownAt,
  pending,
  onPress,
  primary = false,
}: {
  label: string;
  about: string;
  shownAt: number;
  pending: boolean;
  onPress: () => void;
  primary?: boolean;
}): ReactNode {
  return (
    <Button
      variant={primary ? 'primary' : 'secondary'}
      size="sm"
      label={label}
      aria-label={`${label}: ${about}`}
      isDisabled={pending}
      onClick={(e: ReactMouseEvent) => {
        if (pressCounts(e, shownAt)) onPress();
      }}
    />
  );
}

/** A standing yes in force: its sentence, how it stands, and End, Keep it, Go on. */
function GrantRow({ g, now, ctx }: { g: GrantView; now: number; ctx: CardContext }): ReactNode {
  const { told, pending, send } = useAsk(ctx);
  const title = inOneLine(g.title);
  const keeps = ctx.atTheMac && mayKeep(g, now);
  // A button that comes, such as Keep it as the end draws near, waits like a new row.
  const shownAt = useShownAt(`${g.id} ${g.said} ${g.takenBack ?? ''} ${keeps}`);
  const end = () => send('end', () => assistantClient.end(ctx.request, { grant: g.id }));
  return (
    <li className="assistant-grant">
      <p className="assistant-grant-title">
        <InOrder text={title} />
      </p>
      <p className="assistant-offer">
        <SaidLines text={g.said} />
      </p>
      {grantLines(g, now).map((line) => (
        <Line key={line} text={line} />
      ))}
      {g.takenBack && (
        <>
          <Line text={`${g.title}: ${g.takenBack}`} className="assistant-heed" />
          <ButtonRow>
            <Press label="Ask me each time" about={title} shownAt={shownAt} pending={pending} onPress={end} />
            <Press
              label="Go on"
              about={title}
              shownAt={shownAt}
              pending={pending}
              onPress={() => send('goOn', () => assistantClient.goOn(ctx.request, { grant: g.id }))}
            />
          </ButtonRow>
        </>
      )}
      <ButtonRow>
        {keeps && (
          <Press
            label="Keep it"
            about={title}
            shownAt={shownAt}
            pending={pending}
            primary
            onPress={() => send('renew', () => assistantClient.renew(ctx.request, { grant: g.id }))}
          />
        )}
        <Press label="End" about={title} shownAt={shownAt} pending={pending} onPress={end} />
      </ButtonRow>
      <AskedLine told={told} />
    </li>
  );
}

/** One that ended in the last 14 days, struck through, with why, and in Quail on the Mac Allow it again. */
function EndedRow({ g, now, ctx }: { g: GrantView; now: number; ctx: CardContext }): ReactNode {
  const title = inOneLine(g.title);
  return (
    <li className="assistant-grant" data-ended="">
      <p className="assistant-grant-title">
        <s>
          <InOrder text={title} />
        </s>
      </p>
      <Line text={endedSaid(g, now)} />
      {ctx.atTheMac && (
        <AllowSentence
          label="Allow it again"
          about={title}
          ctx={ctx}
          ask={(said) => assistantClient.allow(ctx.request, { grant: g.id, ...(said !== undefined && { said }) })}
        />
      )}
    </li>
  );
}

/** What quail offers to stop asking about, with the record behind it: Allow, Not now, Don't offer this again. */
function OfferRow({ o, ctx }: { o: OfferView; ctx: CardContext }): ReactNode {
  const { told, pending, send } = useAsk(ctx);
  const shownAt = useShownAt(o.said);
  const about = inOneLine(o.said);
  const notNow = (forGood: boolean) =>
    send(forGood ? 'never' : 'notNow', () =>
      assistantClient.notNow(ctx.request, { effect: o.from.effect, ...(forGood && { forGood }) }),
    );
  const putAway = (
    <>
      <Press label="Not now" about={about} shownAt={shownAt} pending={pending} onPress={() => notNow(false)} />
      <Press
        label="Don't offer this again"
        about={about}
        shownAt={shownAt}
        pending={pending}
        onPress={() => notNow(true)}
      />
    </>
  );
  const record = (
    <>
      <Line text={o.covers} />
      <Line text={o.stillAsks} className="assistant-offer" />
    </>
  );
  return (
    <li className="assistant-grant">
      <p className="assistant-grant-title">Let quail do this by itself?</p>
      <Line text={o.record} />
      {ctx.atTheMac ? (
        <AllowSentence
          sentence={o.said}
          about={about}
          ctx={ctx}
          ask={(said) => assistantClient.allow(ctx.request, { effect: o.from.effect, said })}
          after={record}
          more={putAway}
        />
      ) : (
        <>
          <p className="assistant-offer">
            <SaidLines text={o.said} />
          </p>
          {record}
          <Line text="You can allow this in Quail on your Mac." />
          <ButtonRow>{putAway}</ButtonRow>
        </>
      )}
      <AskedLine told={told} />
    </li>
  );
}

/** Where a starter acts: the places quail has seen to choose from and, where one may be typed, a field. */
function PlacePicker({
  place,
  value,
  onChange,
}: {
  place: NonNullable<StarterView['place']>;
  value: string;
  onChange: (place: string) => void;
}): ReactNode {
  return (
    <div className="assistant-place">
      {place.typed && <TextInput label={place.label} value={value} onChange={onChange} />}
      {place.choices.length > 0 && (
        <RadioList
          label={place.typed ? `Or one Quail knows` : place.label}
          value={place.choices.includes(value) ? value : ''}
          onChange={onChange}
        >
          {place.choices.map((choice) => (
            // The name is somebody's, so it is shown on one line, as text.
            <RadioListItem key={choice} value={choice} label={inOneLine(choice)} />
          ))}
        </RadioList>
      )}
    </div>
  );
}

/**
 * A starter: what it lets quail do and, with a place, where. The sentence under it is worked out in the page as the owner
 * chooses (starterSaid), so they read all of what they would allow before they press Allow.
 */
function StarterRow({
  s,
  grants,
  now,
  ctx,
}: {
  s: StarterView;
  grants: readonly GrantView[];
  now: number;
  ctx: CardContext;
}): ReactNode {
  const [place, setPlace] = useState('');
  const title = inOneLine(s.said);
  const gives = starterSaid(s, place, grants, now);
  return (
    <li className="assistant-grant">
      <p className="assistant-grant-title">
        <InOrder text={title} />
      </p>
      {s.place && !s.problem && <PlacePicker place={s.place} value={place} onChange={setPlace} />}
      {'problem' in gives ? (
        <Line text={gives.problem} />
      ) : (
        <AllowSentence
          // A new place is another sentence, read from nothing: what the engine said of the last one is no more.
          key={place}
          sentence={gives.said}
          about={title}
          ctx={ctx}
          ask={(said) =>
            assistantClient.allow(ctx.request, { starter: s.name, ...(s.place && { place }), ...(said && { said }) })
          }
        />
      )}
    </li>
  );
}

/** How many rows the part has, as the page counts its parts: none, and it isn't there. */
export const standingCount = (v: Pick<AssistantView, 'grants' | 'ended' | 'offers' | 'starters'>, atTheMac: boolean) =>
  v.grants.length + v.ended.length + v.offers.length + (atTheMac ? v.starters.filter(({ on }) => !on).length : 0);

/** What it does by itself, what ended, what it could stop asking about, and what it could begin with. */
export function Standing({ view, now, ctx }: { view: AssistantView; now: number; ctx: CardContext }): ReactNode {
  const starters = ctx.atTheMac ? view.starters.filter(({ on }) => !on) : [];
  return (
    <>
      {view.grants.length > 0 && (
        <ul className="assistant-grants">
          {view.grants.map((g) => (
            <GrantRow key={g.id} g={g} now={now} ctx={ctx} />
          ))}
        </ul>
      )}
      {view.ended.length > 0 && (
        <>
          <Heading level={3}>Ended lately</Heading>
          <ul className="assistant-grants">
            {view.ended.map((g) => (
              <EndedRow key={g.id} g={g} now={now} ctx={ctx} />
            ))}
          </ul>
        </>
      )}
      {view.offers.length > 0 && (
        <ul className="assistant-grants">
          {view.offers.map((o) => (
            <OfferRow key={o.from.effect} o={o} ctx={ctx} />
          ))}
        </ul>
      )}
      {starters.length > 0 && (
        <>
          <Heading level={3}>Let quail do something by itself</Heading>
          <ul className="assistant-grants">
            {starters.map((s) => (
              <StarterRow key={s.name} s={s} grants={view.grants} now={now} ctx={ctx} />
            ))}
          </ul>
        </>
      )}
    </>
  );
}
