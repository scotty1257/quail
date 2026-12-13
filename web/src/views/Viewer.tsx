import { Button } from '@astryxdesign/core/Button';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Slider } from '@astryxdesign/core/Slider';
import { Switch } from '@astryxdesign/core/Switch';
import { Text } from '@astryxdesign/core/Text';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { type Camera, fitDistance, PRESETS } from '../../../src/model3d/camera';
import type { PieceKind } from '../../../src/model3d/part';
import { SNAPSHOT } from '../../../src/model3d/pick';
import type { Clip, Scene } from '../../../src/model3d/scene';
import type { Connection } from '../connection';
import type { Conversations } from '../store';
import { sessionViewerSource, type ViewerSource } from '../viewer/link';
import { CameraSync, nextSelection, orbit, panBy, zoomBy } from '../viewer/orbit';
import { PartRenderer, type ViewerColors } from '../viewer/renderer';
import { snapshotAnswer } from '../viewer/snapshot';

/** How long the pane waits after the last hand move before telling the engine the camera. */
const SEND_AFTER_MS = 150;
/** A pointer that moves less than this many pixels between down and up is a click, not a drag. */
const CLICK_SLOP = 4;

const VIEWS = [
  ['front', 'Front'],
  ['top', 'Top'],
  ['right', 'Right'],
  ['iso', 'Iso'],
] as const;

/** The viewer pane for one conversation of the app's connection; its source stops listening when the pane goes. */
export function ViewerPane({
  connection,
  conversations,
  sessionId,
}: {
  connection: Connection;
  conversations: Conversations;
  sessionId: string;
}): ReactNode {
  const [source, setSource] = useState<ReturnType<typeof sessionViewerSource>>();
  useEffect(() => {
    const made = sessionViewerSource(connection, sessionId, conversations);
    setSource(made);
    return () => made.close();
  }, [connection, conversations, sessionId]);
  return source ? <Viewer key={sessionId} source={source} /> : null;
}

/**
 * The 3D viewer pane: the part drawn with WebGL, preset views, a selection filter and a clip. Drag orbits, right-drag
 * or shift-drag pans, the wheel zooms, a click selects (shift-click adds). Hand moves go to the engine 150 ms after the
 * last one, so the next snapshot is the view on screen. It answers the engine's snapshot requests only while it can
 * draw: no WebGL, no part yet, or unmounted, and it stays silent so another viewer can answer.
 *
 * The clip set here is the owner's on-screen section only: the protocol has no method for the owner's clip, so a
 * snapshot shows the engine's.
 */
export function Viewer({ source }: { source: ViewerSource }): ReactNode {
  const frame = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const labels = useRef<HTMLCanvasElement>(null);
  const renderer = useRef<PartRenderer | undefined>(undefined);
  const scene = useRef<Scene | undefined>(undefined);
  const bounds = useRef<{ min: readonly [number, number, number]; max: readonly [number, number, number] }>(undefined);
  const local = useRef<Camera | undefined>(undefined);
  const sync = useRef(new CameraSync());
  const sendTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const frameRequest = useRef(0);
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [kind, setKind] = useState<PieceKind>('face');
  const [clip, setClip] = useState<Clip | null | undefined>(undefined);
  const [engineClip, setEngineClip] = useState<Clip | undefined>(undefined);
  // The latest clip and filter, for listeners made once.
  const clipRef = useRef(clip);
  clipRef.current = clip;
  const kindRef = useRef(kind);
  kindRef.current = kind;

  /** Draws on the next frame, once however many changes come before it: nothing runs while nothing changes. */
  const redraw = useCallback(() => {
    if (frameRequest.current) return;
    frameRequest.current = requestAnimationFrame(() => {
      frameRequest.current = 0;
      renderer.current?.render();
    });
  }, []);

  const showView = useCallback(() => {
    renderer.current?.setView({ camera: local.current, clip });
    redraw();
  }, [clip, redraw]);

  /** Takes a camera the engine holds as the view on screen. */
  const takeEngineCamera = useCallback(() => {
    local.current = undefined;
    showView();
  }, [showView]);

  const send = useCallback(
    (camera: Camera) => {
      sync.current.sending(camera);
      void source.sendCamera(camera).then(() => {
        if (sync.current.sent(camera)) takeEngineCamera();
      });
    },
    [source, takeEngineCamera],
  );

  /** The owner moved the view by hand: show it now, tell the engine once the moves stop. */
  const moveTo = useCallback(
    (camera: Camera, at: 'now' | 'later') => {
      local.current = camera;
      sync.current.moved();
      showView();
      clearTimeout(sendTimer.current);
      if (at === 'now') send(camera);
      else sendTimer.current = setTimeout(() => send(camera), SEND_AFTER_MS);
    },
    [send, showView],
  );

  // The renderer lives as long as the pane: made on mount, its GPU resources freed on unmount.
  useEffect(() => {
    const el = canvas.current;
    const box = frame.current;
    if (!el || !box) return;
    let made: PartRenderer;
    try {
      made = new PartRenderer(el, labels.current ?? undefined);
    } catch {
      setError(
        'This browser could not start WebGL, so the part cannot be drawn. Check that hardware acceleration is on.',
      );
      return;
    }
    renderer.current = made;
    made.setColors(themeColors(box));
    const observer = new ResizeObserver(() => {
      made.resize(el.clientWidth, el.clientHeight, devicePixelRatio);
      made.render();
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frameRequest.current);
      frameRequest.current = 0;
      clearTimeout(sendTimer.current);
      renderer.current = undefined;
      made.dispose();
    };
  }, []);

  // The engine's scene, and the part whenever its mesh changes.
  useEffect(() => {
    let meshId: string | undefined;
    let alive = true;
    const off = source.onScene((next, nextMesh) => {
      scene.current = next;
      setEngineClip(next?.clip);
      if (!next) return;
      renderer.current?.setScene(next);
      if (sync.current.fromEngine(next.camera)) local.current = undefined;
      renderer.current?.setView({ camera: local.current, clip: clipRef.current });
      redraw();
      if (nextMesh === meshId) return;
      meshId = nextMesh;
      setLoading(true);
      source.fetchPart().then(
        (part) => {
          if (!alive || part.meshId !== meshId) return;
          bounds.current = part.bounds;
          renderer.current?.setPart(part);
          setLoading(false);
          setError(undefined);
          redraw();
        },
        (e: Error) => {
          if (!alive) return;
          // The next scene asks again.
          meshId = undefined;
          setError(`The part could not be loaded: ${e.message}`);
        },
      );
    });
    return () => {
      alive = false;
      off();
    };
  }, [source, redraw]);

  // A clip the engine changed replaces the owner's on-screen one.
  const engineClipKey = JSON.stringify(engineClip ?? null);
  useEffect(() => {
    void engineClipKey;
    setClip(undefined);
  }, [engineClipKey]);
  useEffect(showView, [showView]);

  // Snapshots: answered only while there is a part on screen to draw.
  useEffect(
    () =>
      source.onSnapshotRequest((snapshotId, numbers) => {
        const r = renderer.current;
        if (!r?.ready) return;
        source.answerSnapshot(snapshotAnswer(snapshotId, (scale) => r.capture(numbers, scale)));
        redraw();
      }),
    [source, redraw],
  );

  // Pointer and wheel: orbit, pan, zoom and click-select.
  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    let down: { x: number; y: number; lastX: number; lastY: number; pan: boolean; shift: boolean } | undefined;
    const shownCamera = () => local.current ?? scene.current?.camera;
    const onDown = (e: PointerEvent) => {
      if (!scene.current) return;
      el.setPointerCapture(e.pointerId);
      down = {
        x: e.offsetX,
        y: e.offsetY,
        lastX: e.offsetX,
        lastY: e.offsetY,
        pan: e.button === 2 || e.shiftKey,
        shift: e.shiftKey,
      };
      sync.current.dragStart();
    };
    const onMove = (e: PointerEvent) => {
      if (!down) return;
      const dx = e.offsetX - down.lastX;
      const dy = e.offsetY - down.lastY;
      if (Math.hypot(e.offsetX - down.x, e.offsetY - down.y) < CLICK_SLOP) return;
      down.lastX = e.offsetX;
      down.lastY = e.offsetY;
      const camera = shownCamera();
      if (!camera) return;
      moveTo(
        down.pan ? panBy(camera, dx, dy, el.clientHeight, el.clientWidth / el.clientHeight) : orbit(camera, dx, dy),
        'later',
      );
    };
    const onUp = (e: PointerEvent) => {
      if (!down) return;
      const was = down;
      down = undefined;
      const clicked = Math.hypot(e.offsetX - was.x, e.offsetY - was.y) < CLICK_SLOP;
      if (sync.current.dragEnd()) takeEngineCamera();
      if (!clicked || e.button === 2) return;
      const piece = renderer.current?.pieceAt(e.offsetX, e.offsetY, kindRef.current);
      const now = scene.current?.selection ?? [];
      source.sendSelection(nextSelection(now, piece, was.shift));
    };
    const onWheel = (e: WheelEvent) => {
      const camera = shownCamera();
      if (!camera) return;
      e.preventDefault();
      moveTo(zoomBy(camera, e.deltaY), 'later');
    };
    const noMenu = (e: Event) => e.preventDefault();
    el.addEventListener('pointerdown', onDown);
    el.addEventListener('pointermove', onMove);
    el.addEventListener('pointerup', onUp);
    el.addEventListener('pointercancel', onUp);
    el.addEventListener('wheel', onWheel, { passive: false });
    el.addEventListener('contextmenu', noMenu);
    return () => {
      el.removeEventListener('pointerdown', onDown);
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerup', onUp);
      el.removeEventListener('pointercancel', onUp);
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('contextmenu', noMenu);
    };
  }, [moveTo, source, takeEngineCamera]);

  const preset = (name: keyof typeof PRESETS) => {
    const camera = local.current ?? scene.current?.camera;
    if (camera) moveTo({ ...camera, ...PRESETS[name] }, 'now');
  };
  const fit = () => {
    const camera = local.current ?? scene.current?.camera;
    const b = bounds.current;
    if (!camera || !b) return;
    const target = [0, 1, 2].map((i) => (b.min[i] + b.max[i]) / 2) as [number, number, number];
    const centred = { ...camera, target };
    moveTo({ ...centred, distance: fitDistance(centred, SNAPSHOT.width / SNAPSHOT.height, b) }, 'now');
  };
  const shownClip = clip === undefined ? engineClip : (clip ?? undefined);
  const changeClip = (next: Partial<Clip> | null) =>
    setClip(next === null ? null : { axis: 'z', position: 0.5, flip: false, ...shownClip, ...next });

  const disabled = loading || error !== undefined;
  return (
    <section className="viewer" aria-label="3D viewer" ref={frame}>
      <div className="viewer-bar">
        <div className="viewer-group">
          {VIEWS.map(([name, label]) => (
            <Button
              key={name}
              variant="ghost"
              size="sm"
              label={label}
              onClick={() => preset(name)}
              isDisabled={disabled}
            />
          ))}
          <Button variant="ghost" size="sm" label="Fit" onClick={fit} isDisabled={disabled} />
        </div>
        <SegmentedControl label="Select" size="sm" value={kind} onChange={(v) => setKind(v as PieceKind)}>
          <SegmentedControlItem value="face" label="Face" />
          <SegmentedControlItem value="edge" label="Edge" />
          <SegmentedControlItem value="vertex" label="Vertex" />
        </SegmentedControl>
      </div>
      <div className="viewer-stage">
        <canvas ref={canvas} className="viewer-canvas" />
        <canvas ref={labels} className="viewer-labels" />
        {(loading || error) && (
          <div className="viewer-note">
            <Text type="supporting">{error ?? 'Loading the part…'}</Text>
          </div>
        )}
      </div>
      <div className="viewer-bar">
        <Switch
          label="Clip"
          value={shownClip !== undefined}
          isDisabled={disabled}
          onChange={(on) => changeClip(on ? {} : null)}
        />
        {shownClip && (
          <>
            <SegmentedControl
              label="Clip axis"
              size="sm"
              value={shownClip.axis}
              onChange={(axis) => changeClip({ axis: axis as Clip['axis'] })}
            >
              <SegmentedControlItem value="x" label="X" />
              <SegmentedControlItem value="y" label="Y" />
              <SegmentedControlItem value="z" label="Z" />
            </SegmentedControl>
            <div className="viewer-slider">
              <Slider
                label="Clip position"
                isLabelHidden
                min={0}
                max={1}
                step={0.01}
                value={shownClip.position}
                valueDisplay="none"
                onChange={(position: number) => changeClip({ position })}
              />
            </div>
            <Button variant="ghost" size="sm" label="Flip" onClick={() => changeClip({ flip: !shownClip.flip })} />
          </>
        )}
      </div>
    </section>
  );
}

/**
 * The theme's background and accent as '#rrggbb', read from the pane's own computed style (its background, and the
 * colour of its accent text class) and normalised through a canvas, which accepts any colour syntax the page uses.
 */
function themeColors(pane: HTMLElement): ViewerColors {
  const probe = document.createElement('span');
  probe.className = 'viewer-accent';
  pane.append(probe);
  const accent = getComputedStyle(probe).color;
  probe.remove();
  return { background: hexOf(getComputedStyle(pane).backgroundColor, '#ffffff'), accent: hexOf(accent, '#7c3aed') };
}

function hexOf(css: string, fallback: string): string {
  const ctx = document.createElement('canvas').getContext('2d');
  if (!ctx || !css || css === 'transparent' || css === 'rgba(0, 0, 0, 0)') return fallback;
  ctx.fillStyle = fallback;
  ctx.fillStyle = css;
  ctx.fillRect(0, 0, 1, 1);
  const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
  return `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}
