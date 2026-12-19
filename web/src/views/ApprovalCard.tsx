import { Button } from '@astryxdesign/core/Button';
import { DropdownMenu } from '@astryxdesign/core/DropdownMenu';
import { Icon } from '@astryxdesign/core/Icon';
import { TextArea } from '@astryxdesign/core/TextArea';
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Block } from '../../../src/interaction/blocks';
import {
  type ApprovalAction,
  type ApprovalActions,
  allowHeld,
  allowKeyName,
  answeredMark,
  answeredText,
  approvalActions,
  approvalCode,
  approvalKey,
  approvalQuestion,
  type ButtonAnswer,
  dockedApprovals,
  holdAllow,
  isAllowKey,
  keptWith,
  reasonSentence,
} from '../approval';
import { type Arrivals, nextArrivals } from '../arrive';
import { NavArrowDown } from '../icons';
import { folderName } from './page';

type Approval = Extract<Block, { kind: 'approval' }>;

/** An approval answer as decision.answer takes it. */
export type Answer = 'yes' | 'always' | 'project' | 'no' | { feedback: string } | { edit: Record<string, unknown> };

/**
 * Sends an answer to the engine, and says whether it got there: false (or a rejection) when it didn't, and the
 * conversation shows the error, so the card asks again. Getting there is not the engine's answer: the card shows that
 * only when the engine's frame brings it (`block.answer`).
 */
export type SendAnswer = (decisionId: string, answer: Answer) => Promise<boolean>;

/** The answer this card sent, for one decision; `folded` once its buttons have folded away. */
interface Given {
  decisionId: string;
  folded: boolean;
}

/** The page's platform, which the allow key's hint is worded for; none where there is no navigator. */
const platform = (): string => (typeof navigator === 'undefined' ? '' : navigator.platform);

/** Whether the owner asked for reduced motion: then there is no fold to wait for. */
const holdsStill = (): boolean =>
  typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Told while a card has sent an answer and not yet drawn its answered line, so the dock keeps it until then. */
export type KeepCard = (decisionId: string, keep: boolean) => void;

/**
 * An approval the agent waits on, in a faint box: the question, what would run (or the diff, or the plan), why quail
 * asks even in auto mode, and a row of buttons holding exactly the answers the engine offered, the rarer ones under
 * More. Enter never allows from outside the card; Cmd/Ctrl+Enter allows once and Escape declines, for the newest
 * waiting card (`autoFocus`, which owns those window-wide keys, names them on its buttons, and never moves the
 * focus). A card sends one answer: its buttons fold away, and the answered line shows once the engine's frame says
 * how the decision was answered, never before. Answered in another tab or on the Mac, the buttons give way to the
 * answer at once.
 */
export function ApprovalCard({
  block,
  onAnswer,
  autoFocus,
  folder,
  onKeep,
  rises,
}: {
  block: Approval;
  onAnswer: SendAnswer;
  autoFocus: boolean;
  /** The conversation's working folder, which the question names when a command runs there. */
  folder?: string;
  /** The dock's: told while this card's answer, sent from here, has yet to show (see KeepCard). */
  onKeep?: KeepCard;
  /** The dock's: the card arrived live, so it rises into place there as a card does in the transcript. */
  rises?: boolean;
}): ReactNode {
  const [open, setOpen] = useState<'edit' | 'feedback'>();
  const [text, setText] = useState('');
  const [given, setGiven] = useState<Given>();
  /**
   * The decision this card has sent an answer for. A ref, set before React draws anything, so a second press in the
   * same moment (a double click, Run then Don't run, a menu item then Ctrl+Enter) finds it and sends nothing.
   */
  const sentFor = useRef<string>(undefined);
  const { decisionId } = block;
  const waiting = block.answer === undefined;
  const mine = given?.decisionId === decisionId ? given : undefined;

  const send = useCallback(
    (answer: Answer) => {
      if (sentFor.current === decisionId) return;
      sentFor.current = decisionId;
      setGiven({ decisionId, folded: holdsStill() });
      const lost = () => {
        if (sentFor.current !== decisionId) return;
        sentFor.current = undefined;
        setGiven(undefined);
      };
      void Promise.resolve(onAnswer(decisionId, answer)).then((reached) => reached || lost(), lost);
    },
    [decisionId, onAnswer],
  );

  useEffect(() => {
    if (!autoFocus || !waiting) return;
    const onKey = (e: KeyboardEvent) => {
      // Sent from here, the card has nothing more to say until the engine's frame comes: the keys go on untouched.
      if (sentFor.current === decisionId) return;
      const answer = approvalKey(e, block, open);
      // Another card's open form holds Allow Once back (holdAllow).
      if (!answer || (answer === 'yes' && allowHeld())) return;
      // Taken here, in the capture phase, the key never reaches a focused button's own keydown as well.
      e.preventDefault();
      e.stopPropagation();
      send(answer);
    };
    addEventListener('keydown', onKey, true);
    return () => removeEventListener('keydown', onKey, true);
  }, [autoFocus, waiting, open, block, decisionId, send]);

  // With a form open, Cmd/Ctrl+Enter is taken whether or not this card owns the window's keys, and until the engine
  // answers: a key the page leaves alone reaches the app's menu, whose Allow Once would run the command as asked.
  const holding = waiting && open !== undefined;
  useEffect(() => {
    if (!holding) return;
    const release = holdAllow();
    const take = (e: KeyboardEvent) => {
      if (isAllowKey(e)) e.preventDefault();
    };
    addEventListener('keydown', take, true);
    return () => {
      removeEventListener('keydown', take, true);
      release();
    };
  }, [holding]);

  /**
   * Hears the fold finish: when it ends, and when it is cut short (Reduce Motion turned on mid-fold, or the card
   * hidden), which React has no prop for. Either way it is done, so the card never waits on a fold that won't end.
   * An animation inside the fold (a button's own) is not the fold.
   */
  const watchFold = useCallback((fold: HTMLDivElement | null) => {
    if (!fold) return;
    const done = (e: Event) => {
      if (e.target === fold) setGiven((g) => g && { ...g, folded: true });
    };
    for (const type of ['animationend', 'animationcancel']) fold.addEventListener(type, done);
    return () => {
      for (const type of ['animationend', 'animationcancel']) fold.removeEventListener(type, done);
    };
  }, []);

  /** An answer chosen on a button or in a menu: Edit and the note open their forms, which answer only when sent. */
  function choose(answer: ButtonAnswer) {
    if (sentFor.current === decisionId) return;
    if (answer === 'edit' || answer === 'feedback') {
      setOpen(answer);
      setText(answer === 'edit' ? (block.command ?? '') : '');
      return;
    }
    send(answer);
  }

  function sendText() {
    const value = text.trim();
    if (!value) return;
    send(open === 'edit' ? { edit: { command: value } } : { feedback: value });
  }

  // Only the engine's answer settles the card: until its frame says so, a slow or offline link may never deliver ours.
  // An answer given here also waits for its fold, so the line doesn't cut it short.
  const settled = !waiting && (mine === undefined || mine.folded);
  const code = approvalCode(block);

  // In the dock, a card answered here stays until its answered line is due, then goes to the transcript. Told before
  // the paint, so the line is never drawn in the dock for a frame first.
  const keeping = mine !== undefined && !settled;
  useLayoutEffect(() => {
    if (!keeping || !onKeep) return;
    onKeep(decisionId, true);
    return () => onKeep(decisionId, false);
  }, [keeping, decisionId, onKeep]);

  return (
    // A named section is a region, which a screen reader lists among the page's landmarks.
    <section
      className={`approval risk-${block.risk}${rises ? ' rise-card' : ''}`}
      data-answered={settled ? '' : undefined}
      aria-label={`Approve ${block.tool}`}
    >
      <p className="approval-question">{approvalQuestion(block, folder && folderName(folder))}</p>
      {code !== undefined && <pre className="approval-preview">{code}</pre>}
      {block.reason && <p className="approval-reason">{reasonSentence(block.reason)}</p>}
      {settled ? (
        <AnsweredLine answer={block.answer ?? ''} />
      ) : (
        <div
          ref={watchFold}
          className="approval-fold"
          data-folding={mine ? (open ? 'form' : 'actions') : undefined}
          inert={mine !== undefined}
        >
          <div className="approval-ask">
            {open ? (
              <form
                className="approval-note"
                onSubmit={(e) => {
                  e.preventDefault();
                  sendText();
                }}
                // Escape in the box is the box's. Docked, the card sits in the composer's column, where Escape
                // leaves a message edit (revise.ts), which the owner, writing here, does not mean to.
                onKeyDown={(e) => {
                  if (e.key === 'Escape') e.stopPropagation();
                }}
              >
                <TextArea
                  label={open === 'edit' ? 'The command to run' : 'What Quail should do instead'}
                  isLabelHidden
                  value={text}
                  rows={open === 'edit' ? 2 : 1}
                  onChange={setText}
                  placeholder={open === 'edit' ? '' : 'Tell Quail what to do instead'}
                />
                <div className="approval-choices">
                  <Button variant="ghost" label="Back" onClick={() => setOpen(undefined)} />
                  <Button
                    type="submit"
                    variant={open === 'edit' ? 'primary' : 'destructive'}
                    label={open === 'edit' ? 'Run the edited command' : 'Decline with this note'}
                    isDisabled={!text.trim()}
                  />
                </div>
              </form>
            ) : (
              <Actions actions={approvalActions(block)} ownsKeys={autoFocus} onChoose={choose} />
            )}
          </div>
        </div>
      )}
    </section>
  );
}

/** The keys the card that owns the window's keys answers to, as aria-keyshortcuts names them, by answer. */
const SHORTCUTS: Partial<Record<ButtonAnswer, string>> = { yes: 'Control+Enter Meta+Enter', no: 'Escape' };

/** The hint each of those keys shows inside its button, as the keyboard prints it. */
const keyHint = (answer: ButtonAnswer): string | undefined =>
  answer === 'yes' ? allowKeyName(platform()) : answer === 'no' ? 'Esc' : undefined;

/**
 * The card's answers: a row of buttons, Allow once first and filled, then More with the rarer answers in the
 * terminal's words (none when there are none). The row wraps on a narrow screen. On the card that owns the window's
 * keys, Allow once and No name theirs in a quiet hint, which a screen reader skips (`aria-keyshortcuts` says it) and a
 * touch screen hides (the stylesheet's `pointer: coarse`): a phone's keyboard has no ⌘ or Esc.
 *
 * Under the row, a line says what Always allow grants, in the tooltip's words. Only a touch screen shows it (the
 * stylesheet's `pointer: coarse`): there a tap acts at once, and Astryx opens no tooltip on a tap that acts, so the
 * grant would otherwise go unread. A screen reader skips it, having the same words as the button's description.
 */
function Actions({
  actions,
  ownsKeys,
  onChoose,
}: {
  actions: ApprovalActions;
  ownsKeys: boolean;
  onChoose: (answer: ButtonAnswer) => void;
}): ReactNode {
  const grant = actions.buttons.find((b) => b.answer === 'always');
  return (
    <>
      <div className="approval-actions">
        {actions.buttons.map((action) => (
          <ActionButton key={action.answer} action={action} ownsKeys={ownsKeys} onChoose={onChoose} />
        ))}
        {actions.more.length > 0 && (
          <DropdownMenu
            placement="below"
            alignment="end"
            items={actions.more.map((item) => ({
              id: item.answer,
              label: item.label,
              onClick: () => onChoose(item.answer),
            }))}
            renderTrigger={(trigger) => (
              <Button variant="ghost" label="More answers" endContent={<Icon icon={NavArrowDown} />} {...trigger}>
                More
              </Button>
            )}
          />
        )}
      </div>
      {grant?.wording && (
        <p className="approval-grant" aria-hidden="true">
          {`${grant.label}: ${grant.wording}`}
        </p>
      )}
    </>
  );
}

/** One answer's button: its short name, with the terminal's wording as its tooltip and accessible description. */
function ActionButton({
  action,
  ownsKeys,
  onChoose,
}: {
  action: ApprovalAction;
  ownsKeys: boolean;
  onChoose: (answer: ButtonAnswer) => void;
}): ReactNode {
  const hint = ownsKeys ? keyHint(action.answer) : undefined;
  return (
    <Button
      variant={action.answer === 'yes' ? 'primary' : 'secondary'}
      label={action.label}
      tooltip={action.wording}
      aria-keyshortcuts={hint ? SHORTCUTS[action.answer] : undefined}
      endContent={
        hint && (
          <span className="approval-key" aria-hidden="true">
            {hint}
          </span>
        )
      }
      onClick={() => onChoose(action.answer)}
    />
  );
}

/** What the dock holds (dockedApprovals), the ids the transcript leaves out for it, and how a card asks to stay. */
export interface ApprovalDockState {
  approvals: Approval[];
  ids: ReadonlySet<string>;
  keep: KeepCard;
}

/**
 * The approvals docked on the composer, from the conversation's blocks: every one waiting, and one answered from the
 * dock until its fold is over (KeepCard). The conversation hands `approvals` to ApprovalDock and `ids` to the
 * transcript, which leaves those out.
 */
export function useApprovalDock(blocks: readonly Block[]): ApprovalDockState {
  const [kept, setKept] = useState<ReadonlySet<string>>(() => new Set());
  const keep = useCallback<KeepCard>((decisionId, on) => setKept((k) => keptWith(k, decisionId, on)), []);
  const approvals = dockedApprovals(blocks, kept);
  return { approvals, ids: new Set(approvals.map((b) => b.id)), keep };
}

/**
 * The pending approvals, docked on top of the composer and joined to it, so one stays in view until it is answered.
 * Several stand in the transcript's order, the newest last, nearest the composer: it owns the window's keys, as the
 * newest card always has, and its buttons name them. The stack takes at most half the window and scrolls itself past
 * that, so when a new one arrives the stack shows it from its top, its buttons held on the stack's bottom edge
 * (app.css). The keys stay the newest's while the owner scrolls an older one into view: the hints say whose they are.
 *
 * A card that arrives while the page watches the conversation live (`session`, `caughtUp`: see nextArrivals) rises
 * into place as a card does in the transcript. Answered, it moves to the transcript, which knows it came from here and
 * does not raise it again. Marked `data-own-scroll`, so a wheel the stack takes is not the reader leaving the end of
 * the transcript (follow.ts). Nothing when none waits.
 */
export function ApprovalDock({
  approvals,
  onAnswer,
  onKeep,
  folder,
  session,
  caughtUp,
}: {
  approvals: readonly Approval[];
  onAnswer: SendAnswer;
  onKeep: KeepCard;
  folder?: string;
  session: string;
  caughtUp: boolean;
}): ReactNode {
  const owner = approvals.findLast((b) => b.answer === undefined)?.id;
  const newest = approvals.at(-1)?.id;
  const stack = useRef<HTMLDivElement>(null);
  const arrived = useDockArrivals(session, caughtUp, approvals);
  useLayoutEffect(() => {
    if (newest !== undefined && stack.current) showNewest(stack.current);
  }, [newest]);
  if (approvals.length === 0) return null;
  return (
    <div className="approval-dock" ref={stack} data-own-scroll="">
      {approvals.map((block) => (
        <ApprovalCard
          key={block.id}
          block={block}
          onAnswer={onAnswer}
          autoFocus={block.id === owner}
          folder={folder}
          onKeep={onKeep}
          rises={arrived.has(block.id)}
        />
      ))}
    </div>
  );
}

/**
 * The docked cards that arrived live, kept between renders as the transcript keeps its own (nextArrivals). Updating
 * the ref in render is safe: the same approvals give the same Arrivals, so a render that runs twice changes nothing.
 */
function useDockArrivals(session: string, caughtUp: boolean, approvals: readonly Approval[]): Arrivals['arrived'] {
  const seen = useRef<Arrivals | undefined>(undefined);
  seen.current = nextArrivals(seen.current, { session, caughtUp, ids: approvals.map((b) => b.id) }, Date.now());
  return seen.current.arrived;
}

/**
 * Scrolls the dock's stack to its newest card's top, or as far as it goes. Its own scroll only: scrollIntoView would
 * move the transcript too, under the follower (follow.ts). The stack is positioned, so a card's offsetTop is from it.
 */
function showNewest(stack: HTMLElement): void {
  const card = stack.lastElementChild;
  if (card instanceof HTMLElement) stack.scrollTop = card.offsetTop;
}

/** How the approval was answered, after its mark (✓ or ✗), which a screen reader skips: the words say it. */
function AnsweredLine({ answer }: { answer: string }): ReactNode {
  const mark = answeredMark(answer);
  return (
    <p className="approval-answer">
      {mark && <span aria-hidden="true">{`${mark} `}</span>}
      {answeredText(answer)}
    </p>
  );
}
