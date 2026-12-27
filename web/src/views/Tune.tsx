import { Button } from '@astryxdesign/core/Button';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { Heading } from '@astryxdesign/core/Heading';
import { NumberInput } from '@astryxdesign/core/NumberInput';
import { Text } from '@astryxdesign/core/Text';
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import type { MethodResult, TuneRow, TuneView } from '../../../src/engine/protocol/results';
import { nameInOneLine } from '../../../src/util/text';
import { holdAllow, isAllowKey } from '../approval';
import { type Connection, connectionDropped } from '../connection';
import { messageBox, type Next, takeOver, useFocusAfter } from '../focus';
import type { StatusLine } from '../store';
import { LoadError, Loading, ResultLine, useBackOnline, useLoad, usePending } from './page';
import { entryErrorAfterKey, numberEntryMessage } from './Settings';

/** The model and the mode a conversation had as /tune opened its dialog, which goes on tuning them. */
export type Tuned = Pick<StatusLine, 'model' | 'mode'>;

type Answer = MethodResult<'tune.get'>;

const GROUPS = ['Answering', 'Loading'] as const;

/** How far an arrow key moves each value. */
const STEPS: Record<TuneRow['key'], number> = {
  temperature: 0.1,
  topP: 0.05,
  topK: 1,
  minP: 0.01,
  presencePenalty: 0.1,
  repeatPenalty: 0.05,
  ctxSize: 8192,
  batchSize: 64,
};

/** The number a field's text plainly is, with or without commas between its thousands; undefined for any other text. */
function numberIn(text: string): number | undefined {
  const plain = text.trim();
  if (!/^[-\d.,]+$/.test(plain)) return undefined;
  const n = Number(plain.replace(/,(?=\d{3}(\D|$))/g, ''));
  return Number.isFinite(n) ? n : undefined;
}

/** Whether an arrow key has somewhere to go from `n`: not further from the limits, and not from what the field refuses. */
function canStep(n: number | undefined, up: boolean, { min, max, integer }: TuneRow): boolean {
  if (n === undefined || (integer && !Number.isInteger(n))) return false;
  return up ? n < max : n > min;
}

const RELOAD_NEEDED =
  'The new loading values apply once the model loads again. That empties its prompt cache, and stops a reply in another Quail window.';
const RELOAD = 'Reload model';
const RELOAD_ELSEWHERE = 'Reload it in the Quail app or the terminal.';

/**
 * /tune: the values of the model the conversation had as it was typed (`tuned`), each saved as it is changed. It is
 * open while there is a `tuned`, and gives the focus back to the message box. `onError` hears what was refused once it
 * had closed: the press that closes it may send the number in the field it leaves.
 */
export function TuneDialog({
  connection,
  tuned,
  onClose,
  onError,
}: {
  connection: Pick<Connection, 'request' | 'onState'>;
  tuned?: Tuned;
  onClose: () => void;
  onError: (message: string) => void;
}): ReactNode {
  const isOpen = tuned !== undefined;
  const [named, setNamed] = useState<Pick<TuneView, 'model' | 'name'>>();
  // The heading keeps the model's name while the dialog closes, after `tuned` is cleared.
  const name = useRef('');
  if (tuned) name.current = named?.model === tuned.model ? named.name : (tuned.model.split('/').at(-1) ?? tuned.model);

  // By now the dialog has given the focus back to what had it, where that is still on the page.
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !isOpen) takeOver(messageBox);
    wasOpen.current = isOpen;
  }, [isOpen]);

  const onOpenChange = (open: boolean) => {
    if (!open) onClose();
  };
  return (
    <Dialog isOpen={isOpen} onOpenChange={onOpenChange} width={720}>
      <DialogHeader
        title={<span className="tune-title">{`Tune ${nameInOneLine(name.current)}`}</span>}
        onOpenChange={onOpenChange}
      />
      {tuned && <TunePanel connection={connection} tuned={tuned} onView={setNamed} onError={onError} />}
    </Dialog>
  );
}

/**
 * The engine's answers about one model's values, each of which has all of them as they are then. An answer is left out
 * when one to a later request is on the page already, or when the dialog has closed.
 */
function useTuneView({ connection, tuned, onView }: Parameters<typeof TunePanel>[0]) {
  const [view, setView] = useState<TuneView>();
  const asked = useRef(0);
  const answered = useRef(0);
  const live = useRef(false);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  /** Shows what `request` is answered with. Resolves to its note, its number, and whether something was asked after it. */
  const ask = useCallback(
    async (request: () => Promise<Answer>) => {
      const nth = ++asked.current;
      const { view, note } = await request();
      if (live.current && nth > answered.current) {
        answered.current = nth;
        setView(view);
        onView(view);
      }
      return { note, nth, isLast: nth === asked.current };
    },
    [onView],
  );
  const read = useLoad(() => ask(() => connection.request('tune.get', tuned)), [connection, tuned, ask]);
  useBackOnline(connection, read.reload);
  return { view, ask, read, live };
}

function TunePanel(props: {
  connection: Pick<Connection, 'request' | 'onState'>;
  tuned: Tuned;
  onView: (view: TuneView) => void;
  onError: (message: string) => void;
}): ReactNode {
  const { connection, tuned, onError } = props;
  const { view, ask, read, live } = useTuneView(props);
  const id = useId();
  const panel = useRef<HTMLDivElement>(null);
  const [reloading, run] = usePending();
  /**
   * How the last reload went: `nth` numbers one that went well, and `lost` is one whose answer never came, where reading
   * the values again says more.
   */
  const [reloaded, setReloaded] = useState<{ text?: string; nth?: number; lost?: boolean }>();
  /** The number of the last save that went through. */
  const [lastSave, setLastSave] = useState(0);
  useAllowHeld();

  /** Why something was refused, which the page under the dialog says too when the dialog has closed. */
  const refusal = (what: string, e: unknown) => {
    const { message } = e as Error;
    if (!live.current) onError(`${what}: ${message}`);
    return message;
  };
  const save: Save = async (row, value) => {
    setReloaded(undefined);
    try {
      const { nth } = await ask(() => connection.request('tune.set', { ...tuned, key: row.key, value }));
      setLastSave((last) => Math.max(last, nth));
      return undefined;
    } catch (e) {
      return refusal(row.label, e);
    }
  };
  const reload = () =>
    run(async () => {
      setReloaded(undefined);
      try {
        const { note, nth, isLast } = await ask(() => connection.request('tune.reload', tuned));
        setReloaded({ text: note, nth });
        // What was saved while the model was reloading was answered before that was done.
        if (!isLast) read.reload();
      } catch (e) {
        setReloaded({ text: refusal(RELOAD, e), lost: connectionDropped(e) });
      }
    });

  // Only a client that may set a loading value may reload the model.
  const mayReload = view?.rows.some((r) => r.group === 'Loading' && !r.locked);
  const needed = mayReload ? RELOAD_NEEDED : `${RELOAD_NEEDED} ${RELOAD_ELSEWHERE}`;
  const isFound = reloaded?.lost && view && !view.reload;
  // The model loaded without what was saved after the reload was asked for.
  const isOutdated = reloaded?.nth !== undefined && reloaded.nth < lastSave;
  return (
    <div className="tune" ref={panel}>
      <LoadError what="the model's values" error={read.error} onRetry={read.reload} />
      {!view && !read.error && <Loading text="Loading the model's values…" />}
      {GROUPS.map((group) => {
        const rows = view?.rows.filter((r) => r.group === group) ?? [];
        if (rows.length === 0) return null;
        return (
          <section key={group} className="tune-group" aria-labelledby={`${id}-${group}`}>
            <Heading level={3} id={`${id}-${group}`}>
              {group}
            </Heading>
            {rows.map((row) => (
              <TuneField key={row.key} row={row} save={save} />
            ))}
          </section>
        );
      })}
      <div className="tune-foot">
        <ResultLine text={view?.reload ? needed : undefined} />
        {view?.reload && mayReload && (
          <HandingButton
            label={RELOAD}
            variant="secondary"
            isLoading={reloading}
            onClick={() => void reload()}
            next={() => [...(panel.current?.querySelectorAll('input') ?? [])].at(-1)}
          />
        )}
        <ResultLine text={isFound || isOutdated ? undefined : reloaded?.text} />
      </div>
    </div>
  );
}

/** Keeps Allow Once from a call that waits under the dialog, on its card and in the app's menu, and takes its key. */
function useAllowHeld(): void {
  useLayoutEffect(() => {
    const release = holdAllow();
    const take = (e: KeyboardEvent) => {
      if (!isAllowKey(e)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    addEventListener('keydown', take, true);
    return () => {
      removeEventListener('keydown', take, true);
      release();
    };
  }, []);
}

/** A button that goes once it has done its work, and hands the focus on to `next`. */
function HandingButton({ next, ...props }: Parameters<typeof Button>[0] & { next: Next }): ReactNode {
  const button = useRef<HTMLButtonElement>(null);
  useFocusAfter(button, next);
  return <Button {...props} ref={button} size="sm" />;
}

/** Saves a value, or takes the owner's out (null). Resolves to why it was refused, or to undefined. */
type Save = (row: TuneRow, value: number | null) => Promise<string | undefined>;

/** What was last sent for a value, and why it was refused if it was; `nth` counts the answers. */
interface Sent {
  value: number | null;
  error?: string;
  nth: number;
}

/**
 * The line under a value once it was sent, beside what the engine has now (`saved`). A save whose answer was lost did
 * arrive when the engine has it, and one that was changed elsewhere since has nothing more to say.
 */
function sentText(sent: Sent | undefined, saved: number | null): string | undefined {
  if (!sent) return undefined;
  if (sent.value !== saved) return sent.error;
  return saved === null ? 'Reset.' : 'Saved.';
}

/**
 * One value: its field, what applies now where that is not what the field says, and what the maker suggests. As in
 * Settings, a number is sent on Enter or as the field is left, so a run of steps is one save. An empty field says that
 * nothing is set; emptying one that has a value changes nothing, since that is Reset's to do.
 *
 * The field itself is not told the limits: it would put the nearest one in place of a number outside them and save that,
 * where the owner should hear what fits, in the engine's words. So the arrows are held to them here.
 */
function TuneField({ row, save }: { row: TuneRow; save: Save }): ReactNode {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const saved = row.value ?? null;
  // The value on its way to the engine, which the field shows until the answer.
  const [sending, setSending] = useState<{ value: number | null }>();
  const [sent, setSent] = useState<Sent>();
  const sends = useRef(0);
  const value = sending ? sending.value : saved;

  // What the field holds once it is edited: a number, or null while its text is not read yet. The ref is for the commit,
  // which comes in the same event as the number.
  const [draft, setDraft] = useState<number | null>();
  const held = useRef(draft);
  const hold = useCallback((next: number | null | undefined) => {
    held.current = next;
    setDraft(next);
  }, []);
  useEffect(() => {
    if (saved !== null && held.current === saved) hold(undefined);
  }, [saved, hold]);
  const [entryError, setEntryError] = useState<string>();
  // Whether the field holds text it refused, also once a key has cleared `entryError`.
  const isRefused = useRef(false);

  const change = async (next: number | null) => {
    // Back at what the engine has: a refusal was about a number that is no longer in the field.
    if (next === value) return setSent((last) => (last?.error ? undefined : last));
    const nth = ++sends.current;
    setSending({ value: next });
    const error = await save(row, next);
    // A later change is on its way, and its answer says how the value ended up.
    if (nth !== sends.current) return;
    setSending(undefined);
    setSent({ value: next, error, nth });
  };
  const press = (next: number | null) => {
    hold(undefined);
    void change(next);
  };
  const commit = () => {
    if (isRefused.current) return;
    if (typeof held.current === 'number') return void change(held.current);
    // Emptied, or typed back to what it was: the field shows its value again.
    if (held.current === null) press(value);
  };
  // Whether the next number comes from an arrow key: Astryx steps right after onKeyDown, and hands it to onChange.
  const isStep = useRef(false);
  const onKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    const isArrow = e.key === 'ArrowUp' || e.key === 'ArrowDown';
    isStep.current = isArrow && !(e.altKey || e.ctrlKey || e.metaKey || e.shiftKey);
    if (isStep.current) {
      const from = held.current === null ? numberIn(e.currentTarget.value) : (held.current ?? value ?? undefined);
      // From no number at all, Astryx would step from the saved value, or start at 0.
      if (!canStep(from, e.key === 'ArrowUp', row)) {
        isStep.current = false;
        e.preventDefault();
        return;
      }
    }
    setEntryError((current) => entryErrorAfterKey(current, e.key));
  };

  const isUnsaved = sending !== undefined || (draft !== undefined && draft !== saved);
  const said = sentText(sent, saved);
  const line = entryError || (isUnsaved && !sent?.error) ? undefined : said;
  const maker = row.maker;
  const makers = maker?.value;
  return (
    <div className="tune-row">
      <NumberInput
        ref={input}
        label={row.label}
        description={row.help}
        aria-describedby={`${id}-about`}
        value={typeof draft === 'number' ? draft : value}
        step={STEPS[row.key]}
        isIntegerOnly={row.integer}
        // The dialog scrolls, and a wheel over the field in use would step its value instead.
        isWheelEnabled={false}
        controlClassName="field-number"
        isDisabled={row.locked !== undefined}
        entryErrorBehavior="blur-or-enter"
        status={entryError ? { type: 'error', message: entryError } : undefined}
        onEntryErrorChange={(error) => {
          isRefused.current = error !== null;
          setEntryError(numberEntryMessage(error));
        }}
        onInput={() => {
          isStep.current = false;
          hold(null);
        }}
        onKeyDown={onKeyDown}
        onChange={(next) => {
          setEntryError(undefined);
          hold(isStep.current ? Math.min(row.max, Math.max(row.min, next)) : next);
          isStep.current = false;
        }}
        onBlur={commit}
        onEnter={commit}
      />
      <div className="tune-about">
        <div id={`${id}-about`} className="tune-facts">
          {row.now !== String(row.value) && <Text type="supporting">{`Uses ${row.now}`}</Text>}
          {maker && <Text type="supporting">{`Maker suggests ${maker.text}`}</Text>}
          {row.locked && <Text type="supporting">{row.locked}</Text>}
        </div>
        {makers !== undefined && value !== makers && !row.locked && (
          <HandingButton
            label={`Use ${maker?.text} for ${row.label}`}
            variant="ghost"
            onClick={() => press(makers)}
            next={() => input.current}
          >
            Use
          </HandingButton>
        )}
        {value !== null && !row.locked && (
          <HandingButton
            label={`Reset ${row.label}`}
            variant="ghost"
            onClick={() => press(null)}
            next={() => input.current}
          >
            Reset
          </HandingButton>
        )}
      </div>
      <ResultLine text={line} nth={sent?.nth} />
    </div>
  );
}
