/**
 * The image viewer's controls: the annotate toolbar, the chosen tool's options, the zoom controls, and what a key
 * pressed on the image asks for. None of it keeps state or touches the canvas, so the tests render it as markup;
 * ImageViewer.tsx holds the image, the marks and the pointer.
 */
import { Button } from '@astryxdesign/core/Button';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { Text } from '@astryxdesign/core/Text';
import { ToggleButton } from '@astryxdesign/core/ToggleButton';
import { Toolbar } from '@astryxdesign/core/Toolbar';

import { type ComponentType, memo, type ReactNode, type SVGProps } from 'react';
import {
  HIGHLIGHT_INKS,
  type Ink,
  REDACT_COLOR,
  type SizeChoice,
  STROKE_WIDTHS,
  TEXT_INKS,
  TEXT_SIZES,
} from '../annotate';
import {
  Crop,
  DesignPencil,
  OpenSelectHandGesture,
  Redo as RedoIcon,
  Restart,
  Text as TextIcon,
  Undo as UndoIcon,
  ZoomIn,
  ZoomOut,
} from '../icons';
import { ZOOM_STEP } from '../imageview';

/** What the pointer does on the image: move it, or make one kind of mark. */
export type ToolId = 'move' | 'highlight' | 'text' | 'redact' | 'crop';

/**
 * Black out's icon: lines of text with a black bar across the middle one, as a redacted document looks. The bar is the
 * black the tool draws inside an outline in the text colour, so it reads in the dark theme too.
 */
const BlackOutIcon: ComponentType<SVGProps<SVGSVGElement>> = (props) => (
  <svg
    xmlns="http://www.w3.org/2000/svg"
    width={24}
    height={24}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={2}
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
    {...props}
  >
    <path d="M4 4h16M4 20h10" />
    <rect x="3" y="8" width="18" height="8" rx="1.5" strokeWidth={1.5} fill={REDACT_COLOR} />
  </svg>
);

/**
 * The tools, in toolbar order, each with the line that says how to use it, and where a finger uses it differently,
 * the line a phone or tablet shows instead (`touchHint`).
 */
export const TOOLS: {
  id: ToolId;
  name: string;
  icon: ComponentType<SVGProps<SVGSVGElement>>;
  hint: string;
  touchHint?: string;
}[] = [
  {
    id: 'move',
    name: 'Move',
    icon: OpenSelectHandGesture as ComponentType<SVGProps<SVGSVGElement>>,
    hint: 'Drag to move the image when it is zoomed in. Pinch, or hold Ctrl or ⌘ and scroll, to zoom.',
    touchHint: 'Drag to move the image when it is zoomed in. Pinch to zoom.',
  },
  {
    id: 'highlight',
    name: 'Highlight',
    icon: DesignPencil as ComponentType<SVGProps<SVGSVGElement>>,
    hint: 'Drag over the image to highlight.',
  },
  {
    id: 'text',
    name: 'Text',
    icon: TextIcon as ComponentType<SVGProps<SVGSVGElement>>,
    hint: 'Press where the text goes, type, then press Enter.',
  },
  {
    id: 'redact',
    name: 'Black out',
    icon: BlackOutIcon,
    hint: 'Drag over what to hide. The saved image keeps nothing of what was under it.',
  },
  {
    id: 'crop',
    name: 'Crop',
    icon: Crop as ComponentType<SVGProps<SVGSVGElement>>,
    hint: 'Drag the area to keep, then choose Apply.',
  },
];

/**
 * The annotation toolbar: the five tools as toggles (the chosen one pressed), then Undo, Redo and Reset. Astryx's
 * Toolbar makes it one tab stop that the arrow keys move through.
 */
export const AnnotateTools = memo(function AnnotateTools({
  tool,
  onTool,
  canUndo: undoable,
  canRedo: redoable,
  canReset,
  onUndo,
  onRedo,
  onReset,
}: {
  tool: ToolId;
  onTool: (tool: ToolId) => void;
  canUndo: boolean;
  canRedo: boolean;
  canReset: boolean;
  onUndo: () => void;
  onRedo: () => void;
  onReset: () => void;
}): ReactNode {
  return (
    <Toolbar
      className="viewer-tools"
      label="Annotate"
      startContent={TOOLS.map((t) => (
        <ToggleButton
          key={t.id}
          label={t.name}
          isIconOnly
          isPressed={tool === t.id}
          onPressedChange={() => onTool(t.id)}
          icon={<Icon icon={t.icon} />}
        />
      ))}
      endContent={
        <>
          <IconButton
            variant="ghost"
            label="Undo"
            icon={<Icon icon={UndoIcon} />}
            isDisabled={!undoable}
            onClick={onUndo}
          />
          <IconButton
            variant="ghost"
            label="Redo"
            icon={<Icon icon={RedoIcon} />}
            isDisabled={!redoable}
            onClick={onRedo}
          />
          <IconButton
            variant="ghost"
            label="Reset"
            tooltip="Remove every mark"
            icon={<Icon icon={Restart} />}
            isDisabled={!canReset}
            onClick={onReset}
          />
        </>
      }
    />
  );
});

/**
 * A colour as a square, a pixel of ink: in Covey only the avatar is round. Drawn as SVG with a fill attribute: the
 * colours are the inks' own, not theme tokens, and the page's policy has no room for a style attribute in markup.
 */
function Swatch({ color }: { color: string }): ReactNode {
  return (
    <svg className="viewer-swatch" viewBox="0 0 16 16" aria-hidden="true">
      <rect x="2" y="2" width="12" height="12" fill={color} />
    </svg>
  );
}

/** A size choice as a bar of that weight, so the three widths read at a glance without their names. */
function Weight({ level, of }: { level: number; of: number }): ReactNode {
  const height = 2 + (level * 8) / Math.max(1, of - 1);
  return (
    <svg className="viewer-weight" viewBox="0 0 16 16" aria-hidden="true">
      <rect x="2" y={8 - height / 2} width="12" height={height} rx={Math.min(2, height / 2)} fill="currentColor" />
    </svg>
  );
}

function Choices({
  inks,
  ink,
  onInk,
  sizes,
  level,
  onLevel,
  sizeIcon,
}: {
  inks: Ink[];
  ink: string;
  onInk: (color: string) => void;
  sizes: SizeChoice[];
  level: number;
  onLevel: (level: number) => void;
  sizeIcon: (index: number) => ReactNode;
}): ReactNode {
  return (
    <>
      {inks.map((choice) => (
        <ToggleButton
          key={choice.color}
          label={choice.name}
          isIconOnly
          isPressed={ink === choice.color}
          onPressedChange={() => onInk(choice.color)}
          icon={<Swatch color={choice.color} />}
        />
      ))}
      <span className="viewer-divider" aria-hidden="true" />
      {sizes.map((choice, i) => (
        <ToggleButton
          key={choice.name}
          label={choice.name}
          isIconOnly
          isPressed={level === i}
          onPressedChange={() => onLevel(i)}
          icon={sizeIcon(i)}
        />
      ))}
    </>
  );
}

/**
 * The row under the tools: the chosen tool's choices (colours and sizes, or a crop's Apply and Cancel) as a second
 * toolbar, and the line that says how the tool is used. The row is always there, so choosing a tool never moves the
 * image.
 */
export const ToolOptions = memo(function ToolOptions({
  tool,
  ink,
  level,
  onInk,
  onLevel,
  cropping,
  onApplyCrop,
  onCancelCrop,
  notice,
  coarse = false,
}: {
  tool: ToolId;
  /** The chosen tool's colour. */
  ink: string;
  /** The chosen tool's size, as an index into its sizes. */
  level: number;
  onInk: (color: string) => void;
  onLevel: (level: number) => void;
  /** An area is chosen and waits for Apply. */
  cropping: boolean;
  onApplyCrop: () => void;
  onCancelCrop: () => void;
  /** Said in place of the tool's hint, about what the last use of it did: an area too small to black out. */
  notice?: string;
  /** The pointer is a finger (`pointer: coarse`): the hints name no keys or wheel. */
  coarse?: boolean;
}): ReactNode {
  const spec = TOOLS.find((t) => t.id === tool) ?? TOOLS[0];
  const choices =
    tool === 'highlight' ? (
      <Choices
        inks={HIGHLIGHT_INKS}
        ink={ink}
        onInk={onInk}
        sizes={STROKE_WIDTHS}
        level={level}
        onLevel={onLevel}
        sizeIcon={(i) => <Weight level={i} of={STROKE_WIDTHS.length} />}
      />
    ) : tool === 'text' ? (
      <Choices
        inks={TEXT_INKS}
        ink={ink}
        onInk={onInk}
        sizes={TEXT_SIZES}
        level={level}
        onLevel={onLevel}
        sizeIcon={(i) => <span className={i === 0 ? 'viewer-letter viewer-letter-small' : 'viewer-letter'}>A</span>}
      />
    ) : tool === 'crop' && cropping ? (
      <>
        <Button variant="secondary" label="Apply" onClick={onApplyCrop} />
        <Button variant="ghost" label="Cancel crop" onClick={onCancelCrop} />
      </>
    ) : undefined;
  return (
    <div className="viewer-options">
      {choices && (
        <Toolbar className="viewer-choices" label={`${spec.name} options`} size="sm" startContent={choices} />
      )}
      <Text as="p" type="supporting" className="viewer-hint" data-notice={notice ? '' : undefined}>
        {notice ?? ((coarse && spec.touchHint) || spec.hint)}
      </Text>
    </div>
  );
});

/** Zoom out, the zoom as a percentage, zoom in, and one button that switches between the fit and actual size. */
export function ZoomControls({
  label,
  fitted,
  canZoomIn,
  canZoomOut,
  canToggle,
  onZoomIn,
  onZoomOut,
  onToggle,
}: {
  label: string;
  fitted: boolean;
  canZoomIn: boolean;
  canZoomOut: boolean;
  /** False for an image that fits at its own size: the fit and actual size are the same view. */
  canToggle: boolean;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onToggle: () => void;
}): ReactNode {
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset draws a frame and a legend; this is one row of buttons.
    <div className="viewer-zoom" role="group" aria-label="Zoom">
      <IconButton
        variant="ghost"
        size="sm"
        label="Zoom out"
        icon={<Icon icon={ZoomOut} />}
        isDisabled={!canZoomOut}
        onClick={onZoomOut}
      />
      <span className="viewer-zoom-label">{label}</span>
      <IconButton
        variant="ghost"
        size="sm"
        label="Zoom in"
        icon={<Icon icon={ZoomIn} />}
        isDisabled={!canZoomIn}
        onClick={onZoomIn}
      />
      <Button
        variant="ghost"
        size="sm"
        label={fitted ? 'Show at actual size' : 'Fit to window'}
        isDisabled={!canToggle}
        onClick={onToggle}
      >
        {fitted ? 'Actual size' : 'Fit'}
      </Button>
    </div>
  );
}

/** What a key pressed on the image asks for. */
export type StageAction =
  | { type: 'none' }
  | { type: 'undo' }
  | { type: 'redo' }
  | { type: 'zoom'; factor: number }
  | { type: 'toggleFit' }
  | { type: 'pan'; dx: number; dy: number }
  | { type: 'place' };

/** How far an arrow key moves a zoomed image, in CSS pixels; Shift moves it further. */
const PAN_STEP = 40;
const PAN_FAR = 200;

/**
 * What a key does in the viewer. ⌘Z and ⇧⌘Z (Ctrl on other keyboards, and Ctrl+Y) undo and redo; plus and minus
 * zoom, 0 switches between the fit and actual size; the arrow keys move a zoomed image, showing what lies that way;
 * Enter starts the chosen tool's mark in the middle of the image, for the tools that place one (text, a rectangle to
 * black out, a crop). Pure, so the tests call it without a browser.
 */
export function stageKey(
  e: { key: string; shiftKey: boolean; altKey: boolean; metaKey: boolean; ctrlKey: boolean },
  tool: ToolId,
): StageAction {
  const key = e.key.toLowerCase();
  if (e.metaKey || e.ctrlKey) {
    if (key === 'z') return { type: e.shiftKey ? 'redo' : 'undo' };
    if (key === 'y') return { type: 'redo' };
    return { type: 'none' };
  }
  if (e.altKey) return { type: 'none' };
  if (key === '+' || key === '=') return { type: 'zoom', factor: ZOOM_STEP };
  if (key === '-' || key === '_') return { type: 'zoom', factor: 1 / ZOOM_STEP };
  if (key === '0') return { type: 'toggleFit' };
  const step = e.shiftKey ? PAN_FAR : PAN_STEP;
  // An arrow shows what lies that way, so the image moves the other way.
  if (e.key === 'ArrowLeft') return { type: 'pan', dx: step, dy: 0 };
  if (e.key === 'ArrowRight') return { type: 'pan', dx: -step, dy: 0 };
  if (e.key === 'ArrowUp') return { type: 'pan', dx: 0, dy: step };
  if (e.key === 'ArrowDown') return { type: 'pan', dx: 0, dy: -step };
  if (e.key === 'Enter' && (tool === 'text' || tool === 'redact' || tool === 'crop')) return { type: 'place' };
  return { type: 'none' };
}
