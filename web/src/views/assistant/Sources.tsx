import { Button } from '@astryxdesign/core/Button';
import { Switch } from '@astryxdesign/core/Switch';
import { type ChangeEvent, type ReactNode, useRef } from 'react';
import type { AssistantView, OutcomeView, SourceView } from '../../../../src/interaction/assistant';
import { inOneLine } from '../../../../src/util/text';
import { pressedInSight } from '../../approval';
import { answeredSaid, kindLabel, sharedKinds, sharingSaid, sourceSaid, spendingSaid } from '../../assistant';
import { assistantClient } from '../../assistantclient';
import { InOrder } from '../../inorder';
import { AskedLine, pressCounts, useAsk, useShownAt } from './Ask';
import { ButtonRow } from './ButtonRow';
import type { CardContext } from './Cards';

/**
 * What quail looks at, what of the owner's goes to which model, and what it spent today (core 16.4, parts 8 to 10).
 * Security-sensitive: a switch that lets quail look at more, or lets more of the owner's go out, is a setting the engine
 * guards: from a browser it asks for the owner's passkey, and a source is started only where the assistant works, on the
 * Mac. Turning one off is never held up.
 */

const Line = ({ text, className = 'assistant-line' }: { text?: string; className?: string }): ReactNode =>
  text ? (
    <p className={className}>
      <InOrder text={inOneLine(text)} />
    </p>
  ) : null;

/** Saves one setting of the assistant's, and says what came of it. */
function useSetting(ctx: CardContext) {
  const { told, pending, send } = useAsk(ctx);
  const set = (key: string, value: boolean, text: string) =>
    send(key, async () => {
      const { note } = await ctx.request('config.set', { key, value });
      return { text: note ? `${text} ${note}` : text };
    });
  return { told, pending, set };
}

/**
 * A switch of the assistant's, which counts only once the part was in sight: one that comes up under the pointer is
 * flipped by nobody.
 */
function SettingSwitch({
  label,
  description,
  on,
  pending,
  shownAt,
  onlyOff,
  onFlip,
}: {
  label: string;
  description?: string;
  on: boolean;
  pending: boolean;
  shownAt: number;
  /** Why it can't be turned on here; it can still be turned off. */
  onlyOff?: string;
  onFlip: (on: boolean) => void;
}): ReactNode {
  const cantTurnOn = onlyOff !== undefined && !on;
  return (
    <Switch
      label={label}
      description={description}
      size="sm"
      value={on}
      isLoading={pending}
      isDisabled={pending || cantTurnOn}
      disabledMessage={cantTurnOn ? onlyOff : undefined}
      onChange={(checked: boolean, e: ChangeEvent<HTMLInputElement>) => {
        if (pressedInSight(e, shownAt)) onFlip(checked);
      }}
    />
  );
}

/** One question of setup as it stands: what was answered, and what is missing for it to do anything. */
function OutcomeLine({ o }: { o: OutcomeView }): ReactNode {
  return (
    <li className="assistant-grant">
      <Line text={o.asks} />
      <Line text={answeredSaid(o)} className="assistant-offer" />
      <Line text={o.missing} className="assistant-heed" />
    </li>
  );
}

/** A source: its switch, its health with what to do about it, and Look now. */
function SourceRow({ s, now, ctx }: { s: SourceView; now: number; ctx: CardContext }): ReactNode {
  const { told, pending, set } = useSetting(ctx);
  const look = useAsk(ctx);
  const shownAt = useRef(performance.now()).current;
  const label = inOneLine(s.label);
  return (
    <li className="assistant-grant">
      <SettingSwitch
        label={label}
        description={sourceSaid(s, now)}
        on={s.on}
        pending={pending}
        shownAt={shownAt}
        onlyOff={ctx.atTheMac ? undefined : 'You can turn this on in Quail on your Mac.'}
        onFlip={(on) =>
          set(
            `sources.${s.name}`,
            on,
            on
              ? `Quail looks at your ${label.toLowerCase()} now.`
              : `Quail no longer looks at your ${label.toLowerCase()}.`,
          )
        }
      />
      {s.on && (
        <ButtonRow>
          <Button
            variant="ghost"
            size="sm"
            label="Look now"
            aria-label={`Look now: ${label}`}
            isDisabled={look.pending}
            onClick={(e) => {
              if (pressCounts(e, shownAt))
                void look.send('refresh', () => assistantClient.refresh(ctx.request, { source: s.name }));
            }}
          />
        </ButtonRow>
      )}
      <AskedLine told={look.told ?? told} />
    </li>
  );
}

/**
 * What it looks at: the questions of setup with what is missing for each, a switch per source, and why new mail isn't
 * sorted while it can't be.
 */
export function LooksAt({
  view,
  now,
  ctx,
  onSetUp,
}: {
  view: AssistantView;
  now: number;
  ctx: CardContext;
  /** Opens setup, in Quail on the Mac. */
  onSetUp?: () => void;
}): ReactNode {
  const answered = view.outcomes.filter((o) => o.say !== undefined);
  const shownAt = useShownAt(answered.map((o) => o.name).join(' '));
  return (
    <>
      {answered.length > 0 && (
        <ul className="assistant-grants">
          {answered.map((o) => (
            <OutcomeLine key={o.name} o={o} />
          ))}
        </ul>
      )}
      {onSetUp && (
        <ButtonRow>
          <Button
            variant="secondary"
            size="sm"
            label="Change what quail looks at"
            onClick={(e) => {
              if (pressCounts(e, shownAt)) onSetUp();
            }}
          />
        </ButtonRow>
      )}
      <ul className="assistant-grants">
        {view.sources.map((s) => (
          <SourceRow key={s.name} s={s} now={now} ctx={ctx} />
        ))}
      </ul>
      <Line text={view.sorting} className="assistant-heed" />
    </>
  );
}

/** Sharing: whether the assistant's model is on this Mac, and a switch for each kind of the owner's it may get. */
export function Sharing({ view, ctx }: { view: AssistantView; ctx: CardContext }): ReactNode {
  const { told, pending, set } = useSetting(ctx);
  const shownAt = useRef(performance.now()).current;
  const { model } = view;
  const name = inOneLine(model.name);
  return (
    <>
      <Line text={sharingSaid(model)} />
      {sharedKinds(view.sources).map(({ kind, on }) => {
        const label = kindLabel(kind);
        const what = label.replace(/^Your /, 'your ');
        return (
          <SettingSwitch
            key={kind}
            label={label}
            description={model.hosted ? (on ? `It may go to ${name}.` : 'It stays on this Mac.') : undefined}
            on={on}
            pending={pending}
            shownAt={shownAt}
            onFlip={(isOn) =>
              set(
                `share.${kind}`,
                isOn,
                isOn
                  ? `Quail may send ${what} to a model that is not on this Mac.`
                  : `Quail keeps ${what} on this Mac.`,
              )
            }
          />
        );
      })}
      <AskedLine told={told} />
    </>
  );
}

/** What the assistant's work on hosted models cost today, of the most it may. */
export function Spending({ view }: { view: AssistantView }): ReactNode {
  return <Line text={spendingSaid(view.spending)} />;
}
