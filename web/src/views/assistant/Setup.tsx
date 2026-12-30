import { Button } from '@astryxdesign/core/Button';
import { Heading } from '@astryxdesign/core/Heading';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { TextInput } from '@astryxdesign/core/TextInput';
import { type MouseEvent as ReactMouseEvent, type ReactNode, useState } from 'react';
import type { AssistantView, OutcomeView } from '../../../../src/interaction/assistant';
import { inOneLine } from '../../../../src/util/text';
import { answeredSaid, EVERYTHING_ELSE, lacking, modelSaid, setupChoices, setupRead } from '../../assistant';
import { assistantClient } from '../../assistantclient';
import { InOrder } from '../../inorder';
import { AskedLine, pressCounts, useAsk, useShownAt } from './Ask';
import { ButtonRow } from './ButtonRow';
import { type CardContext, SaidLines } from './Cards';

/**
 * Setup, in Quail on the Mac (core 16.4): the model, then what the owner wants, one question for each thing, each
 * answered with Yes, Only with the model on this Mac, or No, and Turn on. One answer sets everything it needs, or
 * nothing. Security-sensitive: an answer gives the standing yeses under its question, so it goes back with the question
 * and those sentences as the owner read them, and the engine gives nothing they did not read. The mail form sends the
 * password once, in one request, and forgets it.
 */

const Line = ({ text, className = 'assistant-line' }: { text?: string; className?: string }): ReactNode =>
  text ? (
    <p className={className}>
      <InOrder text={inOneLine(text)} />
    </p>
  ) : null;

type Say = NonNullable<OutcomeView['say']>;
type By = 'car' | 'bike' | 'foot';

/** Where the owner usually leaves from, and how: with it quail says when to leave, and not only when a thing starts. */
function TravelForm({ o, ctx }: { o: OutcomeView; ctx: CardContext }): ReactNode {
  const [from, setFrom] = useState('');
  const [by, setBy] = useState<By>('car');
  const { told, pending, send } = useAsk(ctx);
  // The answer goes again with it, so what the engine says to read first goes back with the next Save.
  const said = told?.said ?? setupRead(o);
  const shownAt = Math.max(useShownAt(said), told?.said === undefined ? 0 : told.at);
  const say = o.say as Say;
  const save = (e: ReactMouseEvent) => {
    if (!pressCounts(e, shownAt) || !from.trim()) return;
    void send('travel', () => assistantClient.setUp(ctx.request, { outcome: o.name, choice: say, from, by, said }));
  };
  return (
    <div className="assistant-allow">
      <TextInput label="Where do you usually leave from?" value={from} onChange={setFrom} isDisabled={pending} />
      <SegmentedControl label="How you go" size="sm" value={by} onChange={(v) => setBy(v as By)}>
        <SegmentedControlItem value="car" label="By car" />
        <SegmentedControlItem value="bike" label="By bike" />
        <SegmentedControlItem value="foot" label="On foot" />
      </SegmentedControl>
      <Line
        text="Left empty, quail tells you when a thing starts, and not when to leave."
        className="assistant-offer"
      />
      <ButtonRow>
        <Button variant="secondary" size="sm" label="Save" isDisabled={pending || !from.trim()} onClick={save} />
      </ButtonRow>
      {told?.said ? (
        <p className="assistant-offer">
          <SaidLines text={told.said} />
        </p>
      ) : (
        <AskedLine told={told} />
      )}
    </div>
  );
}

/** The owner's mail account, for drafting answers: address and app password, and the servers where quail can't tell. */
function MailForm({ ctx, onDone }: { ctx: CardContext; onDone: () => void }): ReactNode {
  const [address, setAddress] = useState('');
  const [password, setPassword] = useState('');
  const [more, setMore] = useState({ user: '', imap: '', smtp: '' });
  const [servers, setServers] = useState(false);
  const { told, pending, send } = useAsk(ctx);
  const shownAt = useShownAt('mail');
  const connect = async (e: ReactMouseEvent) => {
    if (!pressCounts(e, shownAt) || !address.trim() || !password) return;
    const extra = Object.fromEntries(Object.entries(more).filter(([, value]) => value.trim()));
    const answer = await send('mail', () => assistantClient.mailSetup(ctx.request, { address, password, ...extra }));
    // The password is the account's now, or it was wrong: either way the page keeps it no longer.
    setPassword('');
    if (answer) onDone();
  };
  const field = (name: keyof typeof more, label: string) => (
    <TextInput
      label={label}
      value={more[name]}
      onChange={(value) => setMore((was) => ({ ...was, [name]: value }))}
      isDisabled={pending}
    />
  );
  return (
    <div className="assistant-allow">
      <Line text="Connect your mail account first. Quail keeps the password on this Mac, in a file of its own." />
      <TextInput label="Your mail address" type="email" value={address} onChange={setAddress} isDisabled={pending} />
      <TextInput label="App password" type="password" value={password} onChange={setPassword} isDisabled={pending} />
      {servers ? (
        <>
          {field('user', 'User name, if it is not the address')}
          {field('imap', 'IMAP server, such as imap.example.com')}
          {field('smtp', 'SMTP server, such as smtp.example.com')}
        </>
      ) : (
        <ButtonRow>
          <Button variant="ghost" size="sm" label="Servers and user name" onClick={() => setServers(true)} />
        </ButtonRow>
      )}
      <ButtonRow>
        <Button
          variant="primary"
          size="sm"
          label="Connect"
          isDisabled={pending || !address.trim() || !password}
          onClick={(e) => void connect(e)}
        />
      </ButtonRow>
      <AskedLine told={told} />
    </div>
  );
}

/**
 * One question of setup: what it asks, which says where the owner's data would go, the standing yeses a yes gives, and
 * the answers. What is missing for an answered one stands under it. The engine may answer with more to read first:
 * that is shown, and the same answer counts once it was in sight.
 */
function Question({
  o,
  view,
  ctx,
  reload,
}: {
  o: OutcomeView;
  view: AssistantView;
  ctx: CardContext;
  reload: () => void;
}): ReactNode {
  const { told, pending, send } = useAsk(ctx);
  const read = setupRead(o);
  const asked = told?.said;
  const needsMail = o.name === 'mail' && !view.mailSetUp;
  const choices = setupChoices(view.model.hosted).filter(({ say }) => !needsMail || say === 'no');
  // What can be pressed is part of what was read: Yes that comes where the mail form was waits like a new question.
  const shown = `${read}\n${choices.map(({ label }) => label).join(' ')}`;
  const shownAt = Math.max(useShownAt(shown), asked === undefined ? 0 : (told?.at ?? 0));
  const answer = (say: Say, e: ReactMouseEvent) => {
    if (!pressCounts(e, shownAt)) return;
    const said = asked !== undefined && told?.what === say ? asked : read;
    void send(say, () => assistantClient.setUp(ctx.request, { outcome: o.name, choice: say, said }));
  };
  return (
    <section className="assistant-card" aria-label={inOneLine(o.asks)}>
      <p className="assistant-question">
        <InOrder text={inOneLine(o.asks)} />
      </p>
      {o.gives && (
        <p className="assistant-offer">
          Quail then does this by itself: <SaidLines text={o.gives} />
        </p>
      )}
      {o.say && <Line text={answeredSaid(o)} />}
      {needsMail && <MailForm ctx={ctx} onDone={reload} />}
      <ButtonRow>
        {choices.map(({ say, label }) => (
          <Button
            key={say}
            variant={say === 'yes' ? 'primary' : 'secondary'}
            size="sm"
            label={label}
            aria-label={`${label}: ${inOneLine(o.asks)}`}
            isDisabled={pending}
            onClick={(e) => answer(say, e)}
          />
        ))}
      </ButtonRow>
      {asked && (
        <>
          <Line text="There is more to read first. Read it, then answer again." />
          <p className="assistant-offer">
            <SaidLines text={asked} />
          </p>
        </>
      )}
      {!asked && <AskedLine told={told} />}
      <Line text={o.missing} className="assistant-heed" />
      {o.name === 'day' && (o.say === 'yes' || o.say === 'here') && <TravelForm o={o} ctx={ctx} />}
    </section>
  );
}

/**
 * Turn on: there only once nothing an answered question needs is missing. It switches the assistant on and starts it,
 * as `quail assistant setup` does.
 */
function TurnOn({ view, ctx }: { view: AssistantView; ctx: CardContext }): ReactNode {
  const { told, pending, send } = useAsk(ctx);
  const lacks = lacking(view);
  const shownAt = useShownAt(lacks.join('\n'));
  if (view.on && view.state !== 'paused') return <Line text="The assistant is on." />;
  if (lacks.length)
    return (
      <>
        <Line text="Before it can be turned on:" />
        {lacks.map((line) => (
          <Line key={line} text={line} className="assistant-heed" />
        ))}
      </>
    );
  const turnOn = (e: ReactMouseEvent) => {
    if (!pressCounts(e, shownAt)) return;
    void send('on', async () => {
      if (!view.on) await ctx.request('config.set', { key: 'assistant.on', value: true });
      return assistantClient.resume(ctx.request);
    });
  };
  return (
    <>
      <ButtonRow>
        <Button variant="primary" size="sm" label="Turn on" isDisabled={pending} onClick={turnOn} />
      </ButtonRow>
      <AskedLine told={told} />
    </>
  );
}

/** Setup, which the owner opens with Turn on the assistant and closes when they are done. */
export function Setup({
  view,
  ctx,
  reload,
  onClose,
}: {
  view: AssistantView;
  ctx: CardContext;
  /** Reads the view again: a mail account set up here changes it without a frame. */
  reload: () => void;
  onClose: () => void;
}): ReactNode {
  return (
    <section className="assistant-part assistant-setup" aria-label="Set up the assistant">
      <Heading level={2}>Set up the assistant</Heading>
      <Line text={modelSaid(view.model)} />
      <Line text="To choose another model, open Settings, then Models." className="assistant-offer" />
      {view.outcomes.map((o) => (
        <Question key={o.name} o={o} view={view} ctx={ctx} reload={reload} />
      ))}
      <TurnOn view={view} ctx={ctx} />
      <Line text={EVERYTHING_ELSE} className="assistant-offer" />
      <ButtonRow>
        <Button variant="ghost" size="sm" label="Close setup" onClick={onClose} />
      </ButtonRow>
    </section>
  );
}
