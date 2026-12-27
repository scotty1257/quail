import { Button } from '@astryxdesign/core/Button';
import { List, ListItem } from '@astryxdesign/core/List';
import { Text } from '@astryxdesign/core/Text';
import { TextArea } from '@astryxdesign/core/TextArea';
import { TextInput } from '@astryxdesign/core/TextInput';
import { type ReactNode, type RefObject, useEffect, useId, useRef, useState } from 'react';
import type { MethodResult, ScheduleRow } from '../../../src/engine/protocol/results';
import { codeSpans } from '../../../src/interaction/codespans';
import type { RequestError } from '../connection';
import { useFocusAfterRow } from '../focus';
import { routePath } from '../router';
import { rowAction, rowSubjects } from '../rowname';
import {
  type FormProblems,
  LOOK_AGAIN_MS,
  type Pressed,
  type QuestionForm,
  type Run,
  runOf,
  statusText,
  timingText,
  tooLongFor,
} from '../schedules';
import { useSidewaysRoom } from '../usemore';
import { Confirm, useConfirmedDelete } from './Confirm';
import {
  ErrorLine,
  LoadError,
  type Loaded,
  Loading,
  ownPress,
  type Request,
  ResultLine,
  RowForm,
  usePending,
} from './page';
import type { PageSection } from './Settings';

/**
 * The questions quail asks by itself at set times, in the desktop app's settings: what `/schedule` does, with a form
 * and buttons. Only the app has the section, and the engine answers nobody else (src/engine/data.ts).
 */

/** schedules.list's reply as the page loads it. */
export type ScheduleList = Loaded<MethodResult<'schedules.list'> | undefined>;

/** Whether a part of the page can be seen: the section may be folded or left out by a search, or the window hidden. */
const isSeen = (part: HTMLElement | null): boolean =>
  document.visibilityState !== 'hidden' && part?.checkVisibility() === true;

/** Reads the list again every few seconds while `goesOn` and the owner can see it: nothing says that a run ended. */
function useLookAgain(part: RefObject<HTMLElement | null>, goesOn: boolean, { loading, reload }: ScheduleList): void {
  const isLoading = useRef(loading);
  isLoading.current = loading;
  useEffect(() => {
    if (!goesOn) return;
    const timer = setInterval(() => {
      if (!isLoading.current && isSeen(part.current)) reload();
    }, LOOK_AGAIN_MS);
    return () => clearInterval(timer);
  }, [goesOn, reload, part]);
}

/** The question on one line, with a button that shows all of it when the row has no room for it. */
function Question({ text, subject }: { text: string; subject: string }): ReactNode {
  const line = useRef<HTMLSpanElement>(null);
  const id = useId();
  const { wider } = useSidewaysRoom(line);
  const [isOpen, setOpen] = useState(false);
  const label = isOpen ? 'Show less' : 'Show all';
  return (
    <span className="schedule-question">
      <span ref={line} id={id} className={isOpen ? 'row-title' : 'schedule-cut'}>
        {text}
      </span>
      {(wider || isOpen) && (
        <Button
          variant="ghost"
          size="sm"
          label={label}
          aria-label={rowAction(label, subject)}
          aria-expanded={isOpen}
          aria-controls={id}
          onClick={() => setOpen(!isOpen)}
        />
      )}
    </span>
  );
}

/** One question: what it asks, when it runs and how that went, and what can be done with it. */
function ScheduleItem({
  row,
  subject,
  pressed,
  onRun,
  onRemove,
  addButton,
}: {
  row: ScheduleRow;
  /** What its buttons say they are about: no two rows' are the same. */
  subject: string;
  /** The last press of Run now that worked, with what the engine said to it. */
  pressed?: Pressed & { note: string };
  onRun: () => Promise<void>;
  onRemove: () => Promise<void>;
  addButton: RefObject<HTMLButtonElement | null>;
}): ReactNode {
  const item = useRef<HTMLLIElement>(null);
  useFocusAfterRow(item, () => addButton.current);
  const [error, setError] = useState<string>();
  const [asking, runAsk] = usePending();
  const removal = useConfirmedDelete(onRemove, () => {}, setError);
  const run = runOf(row, pressed, Date.now());
  const goesOn = run === 'starting' || run === 'running';
  const start = () =>
    void runAsk(async () => {
      setError(undefined);
      await onRun().catch((e: Error) => setError(e.message));
    });
  return (
    <ListItem
      ref={item}
      className="schedule-row"
      data-row="schedule"
      label={<Question text={row.prompt} subject={subject} />}
      description={
        <>
          <Text type="supporting" display="block" className={row.wrong && !goesOn ? 'schedule-wrong' : undefined}>
            {statusText(row, run)}
          </Text>
          <ResultLine text={error ?? runText(run, pressed?.note)} />
        </>
      }
      endContent={
        removal.confirming ? (
          <Confirm
            question={`Remove this question?${goesOn ? ' The run that is going on stops.' : ''}`}
            action="Remove"
            doing="Removing…"
            subject={subject}
            confirm={removal}
          />
        ) : (
          <span className="row-actions">
            <Button
              variant="ghost"
              label={asking ? 'Starting…' : 'Run now'}
              aria-label={rowAction(asking ? 'Starting…' : 'Run now', subject)}
              isDisabled={asking || goesOn}
              onClick={start}
            />
            {row.session !== undefined && (
              <Button
                variant="ghost"
                label="Open answer"
                aria-label={rowAction('Open answer', subject)}
                href={routePath({ page: 'conversation', id: row.session })}
              />
            )}
            <Button
              ref={removal.askRef}
              variant="destructive"
              label="Remove"
              aria-label={rowAction('Remove', subject)}
              onClick={() => {
                setError(undefined);
                removal.ask();
              }}
            />
          </span>
        )
      }
    />
  );
}

/** What a press of Run now came to, while that is still news: the row itself says how a run went. */
function runText(run: Run | undefined, note: string | undefined): string | undefined {
  if (run === 'notStarted') return 'macOS has not started the question yet. Press Run now to try again.';
  return run === undefined ? undefined : note;
}

/** The form that adds a question. It stays with what was typed until the engine has added it. */
function AddQuestion({
  examples,
  opener,
  onAdd,
  onClose,
}: {
  examples: string[];
  opener: RefObject<HTMLButtonElement | null>;
  /** Adds what the form holds, and answers with what is wrong with its fields; undefined once it is added. */
  onAdd: (form: QuestionForm) => Promise<FormProblems | undefined>;
  onClose: () => void;
}): ReactNode {
  const [form, setForm] = useState<QuestionForm>({ when: '', question: '' });
  const [problems, setProblems] = useState<FormProblems>({});
  const [error, setError] = useState<string>();
  const [adding, run] = usePending();
  const when = useRef<HTMLInputElement>(null);
  const question = useRef<HTMLTextAreaElement>(null);
  const change = (field: keyof QuestionForm) => (text: string) => {
    setForm((now) => ({ ...now, [field]: text }));
    setProblems((now) => ({ ...now, [field]: undefined }));
  };
  const statusOf = (field: keyof QuestionForm) => {
    const message = problems[field];
    return message === undefined ? undefined : { type: 'error' as const, message };
  };
  const refuse = (wrong: FormProblems) => {
    setProblems(wrong);
    (wrong.when === undefined ? question : when).current?.focus();
  };
  const add = () =>
    void run(async () => {
      setError(undefined);
      try {
        const wrong = tooLongFor(form) ?? (await onAdd(form));
        if (wrong) refuse(wrong);
        // Not when it was cancelled meanwhile: another one may be open by now, with something typed in it.
        else if (when.current) onClose();
      } catch (e) {
        setError((e as Error).message);
      }
    });
  return (
    <RowForm opener={opener} onSave={add} onCancel={onClose}>
      <div className="fact-form">
        <TextInput
          ref={when}
          label="When"
          description={`In one of these forms, on the 24-hour clock: ${examples.join(' · ')}`}
          value={form.when}
          onChange={change('when')}
          status={statusOf('when')}
          isReadOnly={adding}
          autoComplete="off"
          hasSpellCheck={false}
          hasAutoFocus
        />
        <TextArea
          ref={question}
          label="Question"
          description="It can look things up, and changes nothing. Type just the word today for your day’s briefing."
          rows={3}
          value={form.question}
          onChange={change('question')}
          status={statusOf('question')}
          isReadOnly={adding}
        />
        <ErrorLine text={error} onDismiss={() => setError(undefined)} next={() => when.current} />
        <div className="row-actions">
          <Button variant="ghost" label="Cancel" onClick={onClose} />
          <Button
            type="submit"
            variant="primary"
            label={adding ? 'Adding…' : 'Add'}
            isDisabled={adding}
            {...ownPress}
          />
        </div>
      </div>
    </RowForm>
  );
}

/** A sentence of the engine's with its `commands` set as code, announced as it appears. */
function Note({ text }: { text?: string }): ReactNode {
  return (
    <Text type="supporting" display="block" role="status" className="field-line">
      {text && codeSpans(text).map((s, i) => (s.code ? <code key={i}>{s.text}</code> : s.text))}
    </Text>
  );
}

/** The section: every question with its buttons, and the form that adds one. */
export function ScheduledQuestions({ request, list }: { request: Request; list: ScheduleList }): ReactNode {
  const all = useRef<HTMLDivElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const [adding, setAdding] = useState(false);
  const [note, setNote] = useState<string>();
  const [pressed, setPressed] = useState<Record<number, Pressed & { note: string }>>({});
  const rows = list.data?.schedules ?? [];
  const subjects = rowSubjects(rows.map((row) => ({ name: row.prompt, more: timingText(row.timing) })));
  const goesOn = rows.some((row) => ['starting', 'running'].includes(runOf(row, pressed[row.id], Date.now()) ?? ''));
  useLookAgain(all, goesOn, list);

  /**
   * Does something with a question and reads the list again, also after a refusal: the row that was pressed is then not
   * how the question stands. What a refusal says goes in that row, or under the list for a question whose row goes.
   */
  const act = async (press: () => Promise<void>) => {
    setNote(undefined);
    try {
      await press();
    } catch (e) {
      if ((e as Partial<RequestError>).code !== 'notFound') throw e;
      setNote((e as Error).message);
    } finally {
      list.reload();
    }
  };
  const run = ({ id }: ScheduleRow) =>
    act(async () => {
      const said = await request('schedules.run', { id });
      setPressed((now) => ({ ...now, [id]: { ...said, at: Date.now() } }));
    });
  const remove = ({ id }: ScheduleRow) => act(async () => setNote((await request('schedules.remove', { id })).note));
  const add = async (form: QuestionForm) => {
    const added = await request('schedules.add', form);
    if ('refused' in added) return added.refused;
    setNote(added.note);
    list.reload();
    return undefined;
  };
  return (
    <div ref={all} className="schedules">
      <Text type="supporting" display="block">
        Quail asks these by itself at their times, also while the app is closed. Each answer is a new conversation.
      </Text>
      <LoadError what="your scheduled questions" error={list.error} onRetry={list.reload} />
      {!list.data && !list.error && <Loading text="Loading your scheduled questions…" />}
      {list.data && rows.length === 0 && (
        <Text type="supporting" display="block">
          No scheduled questions yet.
        </Text>
      )}
      {rows.length > 0 && (
        <List hasDividers>
          {rows.map((row, i) => (
            <ScheduleItem
              key={row.id}
              row={row}
              subject={subjects[i]}
              pressed={pressed[row.id]}
              onRun={() => run(row)}
              onRemove={() => remove(row)}
              addButton={addButton}
            />
          ))}
        </List>
      )}
      <Note text={note} />
      {adding ? (
        <AddQuestion
          examples={list.data?.examples ?? []}
          opener={addButton}
          onAdd={add}
          onClose={() => setAdding(false)}
        />
      ) : (
        <Button
          ref={addButton}
          variant="secondary"
          label="Add a question"
          onClick={() => {
            setNote(undefined);
            setAdding(true);
          }}
        />
      )}
    </div>
  );
}

/** The scheduled questions as a page section, findable by what they are for and by the words a time is typed in. */
export const schedulesPageSection = (request: Request, list: ScheduleList): PageSection => ({
  title: 'Scheduled questions',
  items: [],
  keywords:
    'schedule ask at set times automatic automatically morning briefing today hourly daily weekdays weekends run now next last answer launchd cron calendar reminders',
  body: () => <ScheduledQuestions request={request} list={list} />,
});
