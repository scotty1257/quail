import { Button } from '@astryxdesign/core/Button';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Slider } from '@astryxdesign/core/Slider';
import { Switch } from '@astryxdesign/core/Switch';
import { Text } from '@astryxdesign/core/Text';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { pagePalette, type ThemeName } from '../../../src/art/pagethemes';
import { type Camera, fitDistance, PRESETS } from '../../../src/model3d/camera';
import type { PieceKind } from '../../../src/model3d/part';
import { SNAPSHOT } from '../../../src/model3d/pick';
import type { Clip, Scene } from '../../../src/model3d/scene';
import type { WirePart } from '../../../src/model3d/wire';
import type { Connection } from '../connection';
import { desktopBridge } from '../desktop';
import { type Next, useFocusAfter } from '../focus';
import { Xmark } from '../icons';
import type { Conversations } from '../store';
import { getTheme, getThemeName, type Theme, useTheme, useThemeName } from '../theme';
import { heldSnapshots, sessionViewerSource, type ViewerSource } from '../viewer/link';
import { CameraSync, EchoSync, nextSelection, orbit, panBy, zoomBy } from '../viewer/orbit';
import { PartRenderer, type ViewerColors } from '../viewer/renderer';
import { LOST_WEBGL, NO_WEBGL, type SnapshotAnswer, snapshotAnswer, snapshotError } from '../viewer/snapshot';
import { FlagBar, type FlagEditing, flagSave } from './FlagBar';

/** How long the pane waits after the last hand move before telling the engine the camera. */
const SEND_AFTER_MS = 150;
/**
 * The same for the clip controls, shorter: the pane draws the engine's clip, so this is the cut's lag behind the
 * slider. 50 ms is about twenty requests a second while the slider moves, each a small local round trip.
 */
const CLIP_SEND_AFTER_MS = 50;
/** A pointer that moves less than this many pixels between down and up is a click, not a drag. */
const CLICK_SLOP = 4;

const VIEWS = [
  ['front', 'Front'],
  ['top', 'Top'],
  ['right', 'Right'],
  ['iso', 'Iso'],
] as const;

/**
 * The viewer source for one conversation of the app's connection, closed when the conversation's view goes. It is made
 * with the view, not with the pane: a model that opens a part and asks for a snapshot in one message asks before there
 * is a pane to hear it, and the source holds the request until the pane has drawn the part (heldSnapshots). While the
 * owner has the pane `away`, snapshots are drawn without it (answerUnseen), so the model still sees the part. `lost`
 * hears of a flag that never reached the engine.
 */
export function useViewerSource(
  connection: Connection,
  conversations: Conversations,
  sessionId: string,
  away: boolean,
  lost: (message: string) => void,
): ViewerSource | undefined {
  const [source, setSource] = useState<ViewerSource>();
  useEffect(() => {
    const made = heldSnapshots(sessionViewerSource(connection, sessionId, conversations, lost));
    setSource(made);
    return () => made.close();
  }, [connection, conversations, sessionId, lost]);
  useEffect(() => (source && away ? answerUnseen(source) : undefined), [source, away]);
  return source;
}

/**
 * Answers snapshot requests with no pane on the page, each from a drawing made for it and freed after: a pane put away
 * holds no part and no graphics memory. The part is fetched when the first picture of it is asked for. With no WebGL
 * the answer says so, and one whose part can't be had is answered by the source (heldSnapshots). Returns the way to
 * stop.
 */
function answerUnseen(source: ViewerSource): () => void {
  let scene: Scene | undefined;
  let meshId: string | undefined;
  let stopped = false;
  // One try for each: a source with heldSnapshots asks again after every fetch, this one's own included.
  const tried = new Set<string>();
  const offScene = source.onScene((next, nextMesh) => {
    scene = next;
    meshId = nextMesh;
  });
  const offSnapshots = source.onSnapshotRequest((snapshotId, numbers) => {
    if (tried.has(snapshotId)) return;
    tried.add(snapshotId);
    source.fetchPart().then(
      (part) => {
        if (stopped || !scene) return;
        // Another part took its place while this one was fetched: the source asks again now, and that one is fetched.
        if (part.meshId !== meshId) return void tried.delete(snapshotId);
        const answer = drawnOnce(part, scene, (r) => snapshotAnswer(snapshotId, (scale) => r.capture(numbers, scale)));
        source.answerSnapshot(answer ?? snapshotError(snapshotId, NO_WEBGL));
      },
      // The source has answered with why.
      () => {},
    );
  });
  return () => {
    stopped = true;
    offScene();
    offSnapshots();
  };
}

/**
 * The pane's answer to a snapshot request: the picture while the part drawn is the scene's, or why the browser can't
 * draw one. Undefined while the scene's part is not here yet.
 */
function answerFrom(
  r: PartRenderer | undefined,
  sceneMeshId: string | undefined,
  snapshotId: string,
  numbers: Scene['numbers'],
): SnapshotAnswer | undefined {
  // The renderer is made when the pane is, so with none the browser gave no WebGL.
  if (!r) return snapshotError(snapshotId, NO_WEBGL);
  if (r.contextLost) return snapshotError(snapshotId, LOST_WEBGL);
  if (!r.canSnapshot(sceneMeshId)) return undefined;
  return snapshotAnswer(snapshotId, (scale) => r.capture(numbers, scale));
}

/** What `draw` makes of a part and its scene with a renderer of its own; undefined when the browser gives no WebGL. */
function drawnOnce<T>(part: WirePart, scene: Scene, draw: (r: PartRenderer) => T): T | undefined {
  let made: PartRenderer;
  try {
    made = new PartRenderer(document.createElement('canvas'));
  } catch {
    return undefined;
  }
  try {
    made.setColors(themeColors(document.body, getTheme(), getThemeName()));
    made.setPart(part, part.meshId);
    made.setScene(scene);
    return draw(made);
  } finally {
    made.dispose();
  }
}

/** The pane's WebGL: there, never started, or taken back by the browser for now. */
type Graphics = 'on' | 'none' | 'lost';

/**
 * What the pane says while it has no WebGL to draw the part with, and what the owner can do about it. Measured in
 * Chromium by crashing its graphics process: it gives WebGL back by itself after the first crash, after the second only
 * to a reloaded page, and after the fourth not even then. The Quail app has no setting for hardware acceleration.
 */
function graphicsNote(graphics: Graphics): string | undefined {
  if (graphics === 'on') return undefined;
  const inApp = desktopBridge() !== undefined;
  if (graphics === 'lost')
    return inApp
      ? "Quail stopped drawing 3D. The part should come back by itself. If it doesn't, choose Reload in the View menu."
      : "The browser stopped drawing 3D. The part should come back by itself. If it doesn't, reload the page.";
  return inApp
    ? "Quail could not start WebGL, so the part can't be drawn. Choose Reload in the View menu. If that doesn't help, quit Quail and open it again."
    : "This browser could not start WebGL, so the part can't be drawn. Reload the page. If that doesn't help, check that hardware acceleration is on in the browser's settings, then restart the browser.";
}

/**
 * The 3D viewer pane: the part drawn with WebGL, preset views, a selection filter, a clip and flags. Drag orbits,
 * right-drag or shift-drag pans, the wheel zooms, a click selects (shift-click adds), and a click on a flag's box opens
 * it in the flag editor. Flags are drawn from the engine's scene only: the editor sends viewer.flag and the scene that
 * comes back shows the change. Hand moves go to the engine 150 ms after the
 * last one (at once when the pointer comes up), so the next snapshot is the view on screen. The clip controls set the
 * engine's clip with viewer.clip, and the pane draws the scene's clip, so a snapshot shows the cut the owner sees. It
 * answers the engine's snapshot requests as soon as it can (see answerFrom): with a picture, or with why there can be
 * none. A source with heldSnapshots asks it again once a part has loaded. `onClose` puts the pane away; the terminal's
 * viewer window, which the owner closes as a window, gives none.
 */
export function Viewer({
  source,
  onClose,
  focusAfter,
}: {
  source: ViewerSource;
  onClose?: () => void;
  /** What takes the keyboard when the pane goes holding it. */
  focusAfter?: Next;
}): ReactNode {
  const frame = useRef<HTMLDivElement>(null);
  useFocusAfter(frame, () => focusAfter?.());
  const canvas = useRef<HTMLCanvasElement>(null);
  const labels = useRef<HTMLCanvasElement>(null);
  const renderer = useRef<PartRenderer | undefined>(undefined);
  const scene = useRef<Scene | undefined>(undefined);
  const bounds = useRef<{ min: readonly [number, number, number]; max: readonly [number, number, number] }>(undefined);
  const local = useRef<Camera | undefined>(undefined);
  const sync = useRef(new CameraSync());
  const sendTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  /** The camera waiting for sendTimer, so a pointer-up or unmount can send it at once. */
  const pendingCamera = useRef<Camera | undefined>(undefined);
  const clipSync = useRef(new EchoSync<{ clip: Clip | null }>());
  const clipTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const pendingClip = useRef<{ clip: Clip | null } | undefined>(undefined);
  /** The mesh the engine's scene is drawn over: a snapshot waits until the part drawn is that one. */
  const sceneMesh = useRef<string | undefined>(undefined);
  const frameRequest = useRef(0);
  /** Why the scene's part could not be loaded. Kept apart from `graphics`: a part that comes says nothing of WebGL. */
  const [partError, setPartError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [graphics, setGraphics] = useState<Graphics>('on');
  const [kind, setKind] = useState<PieceKind>('face');
  /** The clip the controls show: the owner's while sends are on the way, else the engine's. */
  const [clip, setClip] = useState<Clip | null>(null);
  /** The engine's selection, for Add flag. */
  const [selection, setSelection] = useState<readonly string[]>([]);
  const [editing, setEditing] = useState<FlagEditing>();
  const theme = useTheme();
  const themeName = useThemeName();
  // The latest filter, for listeners made once.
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
    renderer.current?.setHandCamera(local.current);
    redraw();
  }, [redraw]);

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

  /** Sends the camera still waiting for its timer now: the hand move is over (pointer up) or the pane is going. */
  const flushCamera = useCallback(() => {
    clearTimeout(sendTimer.current);
    const camera = pendingCamera.current;
    pendingCamera.current = undefined;
    if (camera) send(camera);
  }, [send]);

  /** The owner moved the view by hand: show it now, tell the engine once the moves stop. */
  const moveTo = useCallback(
    (camera: Camera, at: 'now' | 'later') => {
      local.current = camera;
      sync.current.moved();
      showView();
      pendingCamera.current = camera;
      clearTimeout(sendTimer.current);
      if (at === 'now') flushCamera();
      else sendTimer.current = setTimeout(flushCamera, SEND_AFTER_MS);
    },
    [flushCamera, showView],
  );

  /** Sends the clip still waiting for its timer; the controls take the engine's clip after if the model changed it. */
  const flushClip = useCallback(() => {
    clearTimeout(clipTimer.current);
    const value = pendingClip.current;
    pendingClip.current = undefined;
    if (!value) return;
    clipSync.current.sending(value);
    void source.sendClip(value.clip).then(() => {
      const engine = clipSync.current.sent(value);
      if (engine) setClip(engine.clip);
    });
  }, [source]);

  /** The owner changed the clip controls: show the controls' value now, send it once they stop. */
  const clipTo = useCallback(
    (next: Clip | null) => {
      setClip(next);
      clipSync.current.moved();
      pendingClip.current = { clip: next };
      clearTimeout(clipTimer.current);
      clipTimer.current = setTimeout(flushClip, CLIP_SEND_AFTER_MS);
    },
    [flushClip],
  );

  // A hand move or clip still waiting when the pane goes is sent, so the engine keeps what the owner last saw.
  const flushRef = useRef(() => {});
  flushRef.current = () => {
    flushCamera();
    flushClip();
  };
  useEffect(() => () => flushRef.current(), []);

  // The renderer lives as long as the pane: made on mount, its GPU resources freed on unmount.
  useEffect(() => {
    const el = canvas.current;
    const box = frame.current;
    if (!el || !box) return;
    let made: PartRenderer;
    try {
      made = new PartRenderer(el, labels.current ?? undefined, (lost) => {
        setGraphics(lost ? 'lost' : 'on');
        if (!lost) made.render();
      });
    } catch {
      setGraphics('none');
      return;
    }
    setGraphics('on');
    renderer.current = made;
    const observer = new ResizeObserver(() => {
      made.resize(el.clientWidth, el.clientHeight, devicePixelRatio);
      made.render();
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frameRequest.current);
      frameRequest.current = 0;
      renderer.current = undefined;
      made.dispose();
    };
  }, []);

  // The stylesheet does not reach what a canvas draws, so the theme's colours are given to the renderer again whenever
  // the theme changes. The renderer stays, and with it the camera, the clip and the selection.
  useEffect(() => {
    if (!frame.current) return;
    renderer.current?.setColors(themeColors(frame.current, theme, themeName));
    redraw();
  }, [theme, themeName, redraw]);

  // The engine's scene, and the part whenever its mesh changes.
  useEffect(() => {
    let meshId: string | undefined;
    let alive = true;
    const off = source.onScene((next, nextMesh) => {
      scene.current = next;
      sceneMesh.current = next ? nextMesh : undefined;
      if (!next) return;
      setSelection(next.selection);
      // A flag removed while open in the editor (by the model, or another window) closes it.
      setEditing((e) => (e?.id !== undefined && !next.flags.some((f) => f.id === e.id) ? undefined : e));
      const engineClip = clipSync.current.fromEngine({ clip: next.clip ?? null });
      if (engineClip) setClip(engineClip.clip);
      renderer.current?.setScene(next);
      if (sync.current.fromEngine(next.camera)) local.current = undefined;
      renderer.current?.setHandCamera(local.current);
      redraw();
      if (nextMesh === meshId) return;
      meshId = nextMesh;
      // The old part is not this scene's: it goes, rather than be drawn or snapshotted under the new scene.
      renderer.current?.dropPart();
      setLoading(true);
      source.fetchPart().then(
        (part) => {
          if (!alive || part.meshId !== meshId) return;
          bounds.current = part.bounds;
          renderer.current?.setPart(part, part.meshId);
          setLoading(false);
          setPartError(undefined);
          redraw();
        },
        (e: Error) => {
          if (!alive) return;
          // The next scene asks again.
          meshId = undefined;
          setPartError(`The part could not be loaded: ${e.message}`);
        },
      );
    });
    return () => {
      alive = false;
      off();
    };
  }, [source, redraw]);

  // Snapshots. A part still loading is not answered: the source asks again when it is here, or says why it isn't.
  useEffect(
    () =>
      source.onSnapshotRequest((snapshotId, numbers) => {
        const answer = answerFrom(renderer.current, sceneMesh.current, snapshotId, numbers);
        if (answer) source.answerSnapshot(answer);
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
      // The drag is over: its camera goes now, so a snapshot asked next shows it.
      flushCamera();
      if (sync.current.dragEnd()) takeEngineCamera();
      if (!clicked || e.button === 2) return;
      const flagId = renderer.current?.flagAt(e.offsetX, e.offsetY);
      const flag = scene.current?.flags.find((f) => f.id === flagId);
      if (flag) {
        setEditing({ id: flag.id, target: flag.target, text: flag.text });
        return;
      }
      // While the part cannot be picked (loading, another mesh, a lost context) a click would clear the selection.
      if (!renderer.current?.ready) return;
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
  }, [flushCamera, moveTo, source, takeEngineCamera]);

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
  const shownClip = clip ?? undefined;
  const changeClip = (next: Partial<Clip> | null) =>
    clipTo(next === null ? null : { axis: 'z', position: 0.5, flip: false, ...shownClip, ...next });

  const disabled = loading || partError !== undefined || graphics !== 'on';
  const note = graphicsNote(graphics) ?? partError ?? (loading ? 'Loading the part…' : undefined);
  return (
    <section className="view3d" aria-label="3D viewer" ref={frame}>
      <div className="view3d-bar">
        <div className="view3d-group">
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
        {onClose && (
          <IconButton
            size="sm"
            variant="ghost"
            className="view3d-close"
            label="Close the 3D viewer"
            tooltip="Close"
            icon={<Icon icon={Xmark} />}
            onClick={onClose}
          />
        )}
      </div>
      <div className={graphics === 'on' ? 'view3d-stage' : 'view3d-stage undrawn'}>
        <canvas ref={canvas} className="view3d-canvas" />
        <canvas ref={labels} className="view3d-labels" />
        {note && (
          <div className="view3d-note">
            <Text type="supporting">{note}</Text>
          </div>
        )}
      </div>
      <div className="view3d-bar">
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
              isDisabled={disabled}
              onChange={(axis) => changeClip({ axis: axis as Clip['axis'] })}
            >
              <SegmentedControlItem value="x" label="X" />
              <SegmentedControlItem value="y" label="Y" />
              <SegmentedControlItem value="z" label="Z" />
            </SegmentedControl>
            <div className="view3d-slider">
              <Slider
                label="Clip position"
                isLabelHidden
                min={0}
                max={1}
                step={0.01}
                value={shownClip.position}
                isDisabled={disabled}
                valueDisplay="none"
                onChange={(position: number) => changeClip({ position })}
              />
            </div>
            <Button
              variant="ghost"
              size="sm"
              label="Flip"
              onClick={() => changeClip({ flip: !shownClip.flip })}
              isDisabled={disabled}
            />
          </>
        )}
      </div>
      <FlagBar
        selection={selection}
        editing={editing}
        disabled={disabled}
        onEdit={setEditing}
        onSave={(e) => {
          const request = flagSave(e);
          setEditing(undefined);
          if (!request) return;
          // The words come back when they were lost, unless another flag is being written by then.
          void source.sendFlag(request).then((answered) => {
            if (!answered) setEditing((open) => open ?? e);
          });
        }}
        onRemove={(id) => {
          void source.sendFlag({ id, remove: true });
          setEditing(undefined);
        }}
      />
    </section>
  );
}

/**
 * The theme's background and accent as '#rrggbb', read from the pane's own computed style (its background, and the
 * colour of its accent text class) and normalised through a canvas, which accepts any colour syntax the page uses.
 * `theme` and `name` are the ones the page is in: their own surface and accent stand in for a colour that can't be
 * read.
 */
function themeColors(pane: HTMLElement, theme: Theme, name: ThemeName): ViewerColors {
  const { surface, accent: ownAccent } = pagePalette(theme, name).roles;
  const probe = document.createElement('span');
  probe.className = 'view3d-accent';
  pane.append(probe);
  const accent = getComputedStyle(probe).color;
  probe.remove();
  return {
    background: hexOf(getComputedStyle(pane).backgroundColor, surface),
    accent: hexOf(accent, ownAccent),
  };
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
