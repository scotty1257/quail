import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { Spinner } from '@astryxdesign/core/Spinner';
import { Text } from '@astryxdesign/core/Text';

import { type ReactNode, useEffect, useId, useState } from 'react';
import { nameInOneLine } from '../../../src/util/text';
import { imageFiles, sourceGroups } from '../capture';
import type { CaptureSource, DesktopBridge } from '../desktop';

/** The bridge calls the picker uses: present only in the desktop app (canCapture). */
export type CaptureBridge = Required<Pick<DesktopBridge, 'captureSources' | 'capture'>>;

/** What the picker shows: the list loading, the list, or why there is none. */
type PickerState =
  | { phase: 'loading' }
  | { phase: 'ready'; sources: CaptureSource[]; capturing?: string; error?: string }
  | { phase: 'failed'; error: string };

const FINDING = 'Finding windows…';

/**
 * Screenshot…: a dialog of the windows and screens the app can capture, as a grid of thumbnails with their names.
 * Each is a button, so Tab reaches every one; Escape, a press outside and the X close it, and focus goes back to what
 * opened it. A pick is captured at full size and handed to `onPick` as a File, as a pasted image would be. Without
 * Screen Recording it shows the app's sentence naming where to turn it on. The list is asked for each time it opens,
 * so it is never stale.
 */
export function ScreenshotPicker({
  bridge,
  isOpen,
  onClose,
  onPick,
}: {
  bridge: CaptureBridge;
  isOpen: boolean;
  onClose: () => void;
  onPick: (file: File) => void;
}): ReactNode {
  const [state, setState] = useState<PickerState>({ phase: 'loading' });

  useEffect(() => {
    if (!isOpen) return;
    let live = true;
    setState({ phase: 'loading' });
    bridge.captureSources().then(
      (list) => {
        if (!live) return;
        setState(list.ok ? { phase: 'ready', sources: list.sources } : { phase: 'failed', error: list.error });
      },
      (e: unknown) => live && setState({ phase: 'failed', error: messageOf(e) }),
    );
    return () => {
      live = false;
    };
  }, [isOpen, bridge]);

  async function pick(id: string) {
    if (state.phase !== 'ready' || state.capturing) return;
    const { sources } = state;
    setState({ phase: 'ready', sources, capturing: id });
    const shot = await bridge.capture(id).catch((e: unknown) => ({ ok: false as const, error: messageOf(e) }));
    const [file] = shot.ok ? imageFiles([shot.file]) : [];
    if (file) {
      onPick(file);
      onClose();
      return;
    }
    setState({ phase: 'ready', sources, error: shot.ok ? 'The screenshot came back empty.' : shot.error });
  }

  const onOpenChange = (open: boolean) => {
    if (!open) onClose();
  };
  return (
    <Dialog isOpen={isOpen} onOpenChange={onOpenChange} width={760}>
      <DialogHeader title="Screenshot" subtitle="Pick a window or screen to attach" onOpenChange={onOpenChange} />
      <div className="shot-picker">
        {state.phase === 'loading' && <Spinner shade="subtle" label={FINDING} aria-label={FINDING} />}
        {state.phase === 'failed' && <Text role="alert">{state.error}</Text>}
        {state.phase === 'ready' && (
          <>
            {state.error && <Text role="alert">{state.error}</Text>}
            {state.sources.length === 0 ? (
              <Text type="supporting">There are no windows to capture.</Text>
            ) : (
              <ShotGrid sources={state.sources} capturing={state.capturing} onPick={(id) => void pick(id)} />
            )}
          </>
        )}
      </div>
    </Dialog>
  );
}

/**
 * The picker's sources, screens then windows, each group under its heading as a list of buttons: the thumbnail
 * (decoration; the name is the label) over the name. While one is captured every button is off and that one is
 * marked busy.
 */
export function ShotGrid({
  sources,
  capturing,
  onPick,
}: {
  sources: CaptureSource[];
  capturing?: string;
  onPick: (id: string) => void;
}): ReactNode {
  const id = useId();
  return (
    <>
      {sourceGroups(sources).map((group, g) => (
        <section key={group.heading} className="shot-group" aria-labelledby={`${id}-${g}`}>
          <h3 id={`${id}-${g}`} className="shot-heading">
            {group.heading}
          </h3>
          <ul className="shot-grid">
            {group.sources.map((s) => (
              <li key={s.id}>
                <button
                  type="button"
                  className="shot-source"
                  disabled={capturing !== undefined}
                  aria-busy={capturing === s.id ? true : undefined}
                  onClick={() => onPick(s.id)}
                >
                  <span className="shot-thumb">
                    {s.thumbnail && <img className="shot-image" src={s.thumbnail} alt="" />}
                  </span>
                  <span className="shot-name">{nameInOneLine(s.name)}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </>
  );
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
