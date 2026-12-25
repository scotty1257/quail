import { Button } from '@astryxdesign/core/Button';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Switch } from '@astryxdesign/core/Switch';
import { TextInput } from '@astryxdesign/core/TextInput';
import { isImeKeyEvent } from '@astryxdesign/core/utils';
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { defaultKeepPath, type Letter, type MockupSummary, WIDTHS } from '../../../src/mockup/limits';
import { nameInOneLine } from '../../../src/util/text';
import type { Connection } from '../connection';
import { type Next, useFocusAfter } from '../focus';
import { Xmark } from '../icons';
import { canKeep, KEEP_PATH_LIMIT, type KeepStep, keepAfter, keepEscape, keepLine } from '../mockup/keep';
import { paneScale, scaleLabel, shownVersion } from '../mockup/layout';
import { type MockupSource, sessionMockupSource } from '../mockup/link';
import { PictureTaker } from '../mockup/pictures';
import type { Conversations } from '../store';
import { MockupFrame } from './MockupFrame';

/**
 * The mockup source for one conversation of the app's connection, made once per conversation and closed when the
 * conversation's view goes. The pane and the Compare overlay share it, so a page fetched for one is not fetched again
 * for the other. `lost` hears of a pick or a pointed element that never reached the engine.
 */
export function useMockupSource(
  connection: Connection,
  conversations: Conversations,
  sessionId: string,
  lost: (message: string) => void,
): MockupSource | undefined {
  const [source, setSource] = useState<ReturnType<typeof sessionMockupSource>>();
  useEffect(() => {
    const made = sessionMockupSource(connection, sessionId, conversations, lost);
    setSource(made);
    return () => made.close();
  }, [connection, conversations, sessionId, lost]);
  return source;
}

/**
 * Answers the engine's picture requests for the conversation while its view is open, whether or not the Mockups pane
 * is shown yet: the first show's request arrives with the set that makes the pane appear. The frames go in the page's
 * body, out of sight (PictureTaker).
 */
export function usePictureTaker(source: MockupSource | undefined): void {
  useEffect(() => {
    if (!source) return;
    return new PictureTaker(source, document.body).start();
  }, [source]);
}

/** The summary a source holds, kept current. */
export function useMockups(source: MockupSource): MockupSummary | undefined {
  const [summary, setSummary] = useState<MockupSummary>();
  useEffect(() => source.onMockups(setSummary), [source]);
  return summary;
}

/** The width an element has for its content, kept current. */
export function useWidth(): [(el: HTMLElement | null) => void, number] {
  const [el, setEl] = useState<HTMLElement | null>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    if (!el) return;
    setWidth(el.clientWidth);
    const observer = new ResizeObserver(() => setWidth(el.clientWidth));
    observer.observe(el);
    return () => observer.disconnect();
  }, [el]);
  return [setEl, width];
}

/**
 * The Mockups pane, one of the stacked panes beside the transcript, shown while the conversation has a set. A row of
 * set names; the open set's versions one at a time with an A/B/C switch, drawn at their own width and scaled to the
 * pane (the scale shown); Use this, a Point switch, and Compare for a set of two or more, which opens all of its
 * versions side by side over the transcript (`onCompare`).
 *
 * Choosing a set or a version shows it at once and tells the engine (mockup.open), so the next message's <context>
 * names what the owner is looking at. Use this and Point are the owner's own buttons; what the frame reports while
 * Point is on is sent as the mockup page's words (MockupFrame), and Point turns itself off after one element. `onClose`
 * puts the pane away; the terminal's viewer window, which the owner closes as a window, gives none.
 */
export function MockupsPane({
  source,
  onCompare,
  onClose,
  focusAfter,
}: {
  source: MockupSource;
  onCompare: (set: string) => void;
  onClose?: () => void;
  /** What takes the keyboard when the pane goes holding it. */
  focusAfter?: Next;
}): ReactNode {
  const pane = useRef<HTMLElement>(null);
  useFocusAfter(pane, () => focusAfter?.());
  const summary = useMockups(source);
  const [chosen, setChosen] = useState<{ set: string; letter: Letter } | null>(null);
  const [pointing, setPointing] = useState(false);
  const [measure, available] = useWidth();

  // A version the model shows opens in the engine; follow it here, over the owner's earlier choice.
  const openKey = JSON.stringify(summary?.open ?? null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: openKey stands for summary.open's contents.
  useEffect(() => setChosen(summary?.open ?? null), [openKey]);

  const shown = shownVersion(summary, chosen);
  const choose = useCallback(
    (set: string, letter: Letter) => {
      setChosen({ set, letter });
      setPointing(false);
      source.open(set, letter);
    },
    [source],
  );

  if (!shown) return null;
  const { set, letter } = shown;
  const version = set.versions.find((v) => v.letter === letter) ?? set.versions[0];
  const width = WIDTHS[version.width];
  const scale = paneScale(width, available);
  const name = nameInOneLine(set.name);
  const picked = set.pick === letter;

  return (
    <section className="mockups-pane" aria-label="Mockups" ref={pane}>
      <div className="mockups-bar">
        <ul className="mockups-sets" aria-label="Sets of mockups">
          {(summary?.sets ?? []).map((s) => (
            <li key={s.name}>
              <Button
                size="sm"
                variant={s.name === set.name ? 'secondary' : 'ghost'}
                label={nameInOneLine(s.name)}
                aria-current={s.name === set.name ? 'true' : undefined}
                onClick={() => {
                  const first = shownVersion({ sets: [s], open: null }, null);
                  if (first && s.name !== set.name) choose(s.name, first.letter);
                }}
              />
            </li>
          ))}
        </ul>
        {onClose && (
          <IconButton
            size="sm"
            variant="ghost"
            label="Close the mockups"
            tooltip="Close"
            icon={<Icon icon={Xmark} />}
            onClick={onClose}
          />
        )}
      </div>
      <div className="mockups-controls">
        <SegmentedControl
          label={`Version of ${name}`}
          size="sm"
          value={letter}
          onChange={(v) => choose(set.name, v as Letter)}
        >
          {set.versions.map((v) => (
            <SegmentedControlItem key={v.letter} value={v.letter} label={v.letter} />
          ))}
        </SegmentedControl>
        <span className="mockups-scale">
          {scaleLabel(scale)} of {version.width} ({width} px)
        </span>
        {set.versions.length > 1 && (
          <Button size="sm" variant="ghost" label="Compare" onClick={() => onCompare(set.name)} />
        )}
      </div>
      <div className="mockups-body" ref={measure}>
        <MockupFrame
          key={`${set.name}\u0000${letter}\u0000${version.changedAt}`}
          source={source}
          set={set.name}
          letter={letter}
          changedAt={version.changedAt}
          scale={scale}
          pointing={pointing}
          onPointed={(el) => {
            source.point(set.name, letter, el);
            setPointing(false);
          }}
          title={`Mockup ${name} ${letter}`}
        />
      </div>
      <div className="mockups-actions">
        <Button
          size="sm"
          variant={picked ? 'secondary' : 'primary'}
          label={picked ? `You picked ${letter}` : 'Use this'}
          isDisabled={picked}
          onClick={() => source.pick(set.name, letter)}
        />
        <Switch
          label="Point at an element"
          labelPosition="start"
          size="sm"
          value={pointing}
          onChange={() => setPointing((on) => !on)}
        />
      </div>
      <KeepForm key={`${set.name}\u0000${letter}`} source={source} set={set.name} letter={letter} />
    </section>
  );
}

/**
 * Keep…: saves the shown version as an HTML file in the conversation's folder. The button opens a form in its place
 * (KeepFields), and takes the focus back when the form closes holding it. `start` is where the form begins, closed
 * unless given.
 */
export function KeepForm({
  source,
  set,
  letter,
  start,
}: {
  source: MockupSource;
  set: string;
  letter: Letter;
  start?: { path: string; step?: KeepStep };
}): ReactNode {
  const [open, setOpen] = useState(start);
  const keepButton = useRef<HTMLButtonElement>(null);
  if (open)
    return (
      <KeepFields
        source={source}
        set={set}
        letter={letter}
        start={open}
        opener={keepButton}
        onClose={() => setOpen(undefined)}
      />
    );
  return (
    <div className="mockups-keep">
      <Button
        ref={keepButton}
        size="sm"
        variant="ghost"
        label="Keep…"
        onClick={() => setOpen({ path: defaultKeepPath(set, letter) })}
      />
    </div>
  );
}

/**
 * The open Keep form. A path field starts at the set's safe default name; Save sends it, and when a file is there
 * already the form asks before Replace sends it again with overwrite. The engine decides where a file may go
 * (write_file's rules) and its words are shown as they are. Only these buttons call keep: nothing the mockup's frame
 * sends reaches this form.
 *
 * The form owns Escape (`data-keeps-escape`, see web/src/approval.ts): even with the field empty, Escape closes the
 * form, or on Replace? goes back to the field, and never declines an approval waiting in the transcript. Replace? puts
 * the focus on Cancel, so a stray Enter replaces nothing.
 */
function KeepFields({
  source,
  set,
  letter,
  start,
  opener,
  onClose,
}: {
  source: MockupSource;
  set: string;
  letter: Letter;
  start: { path: string; step?: KeepStep };
  opener: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
}): ReactNode {
  const [path, setPath] = useState(start.path);
  const [step, setStep] = useState<KeepStep | undefined>(start.step);
  const [busy, setBusy] = useState(false);
  const form = useRef<HTMLFieldSetElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  useFocusAfter(form, () => opener.current);
  const confirming = step?.kind === 'confirming';
  const name = `${nameInOneLine(set)} ${letter}`;
  useEffect(() => {
    if (confirming) cancelRef.current?.focus();
  }, [confirming]);

  const send = (to: string, overwrite: boolean) => {
    setBusy(true);
    source
      .keep(set, letter, to, overwrite)
      .then(
        (result) => setStep(keepAfter(result, to)),
        (e: unknown) => setStep(keepAfter({ error: e instanceof Error ? e.message : '' }, to)),
      )
      .finally(() => setBusy(false));
  };
  const onKeyDown = (e: ReactKeyboardEvent) => {
    if (e.key !== 'Escape' || isImeKeyEvent(e.nativeEvent)) return;
    e.preventDefault();
    if (keepEscape(step) === 'back') setStep(undefined);
    else onClose();
  };

  const line = step && keepLine(step);
  if (confirming)
    return (
      <fieldset
        ref={form}
        className="mockups-keep"
        aria-label={`Keep ${name}`}
        data-keeps-escape=""
        onKeyDown={onKeyDown}
      >
        <p className="mockups-keep-line" role="status">
          {line}
        </p>
        <div className="mockups-keep-buttons">
          <Button size="sm" variant="primary" label="Replace" isDisabled={busy} onClick={() => send(path, true)} />
          <Button ref={cancelRef} size="sm" variant="ghost" label="Cancel" onClick={() => setStep(undefined)} />
        </div>
      </fieldset>
    );

  const save = () => {
    if (canKeep(path) && !busy) send(path, false);
  };
  return (
    <fieldset
      ref={form}
      className="mockups-keep"
      aria-label={`Keep ${name}`}
      data-keeps-escape=""
      onKeyDown={onKeyDown}
    >
      <div className="mockups-keep-field">
        <TextInput
          label={`Save ${name} as`}
          size="sm"
          value={path}
          hasAutoFocus
          onChange={(text) => {
            setPath(text.slice(0, KEEP_PATH_LIMIT));
            setStep(undefined);
          }}
          onEnter={save}
        />
      </div>
      <div className="mockups-keep-buttons">
        <Button size="sm" variant="primary" label="Save" isDisabled={busy || !canKeep(path)} onClick={save} />
        <Button size="sm" variant="ghost" label={step?.kind === 'saved' ? 'Close' : 'Cancel'} onClick={onClose} />
      </div>
      {line && (
        <p className="mockups-keep-line" role="status">
          {line}
        </p>
      )}
    </fieldset>
  );
}
