import {
  Activity as ActivityGlyph,
  AppWindow as AppWindowGlyph,
  ArrowUp as ArrowUpGlyph,
  Attachment as AttachmentGlyph,
  Brain as BrainGlyph,
  Bug as BugGlyph,
  ChatBubble as ChatBubbleGlyph,
  ChatBubbleQuestion as ChatBubbleQuestionGlyph,
  ChatPlusIn as ChatPlusInGlyph,
  Check as CheckGlyph,
  ClockRotateRight as ClockRotateRightGlyph,
  Code as CodeGlyph,
  Copy as CopyGlyph,
  Crop as CropGlyph,
  Cube as CubeGlyph,
  DesignPencil as DesignPencilGlyph,
  Download as DownloadGlyph,
  EditPencil as EditPencilGlyph,
  Eye as EyeGlyph,
  Folder as FolderGlyph,
  GitBranch as GitBranchGlyph,
  GitCompare as GitCompareGlyph,
  GitFork as GitForkGlyph,
  Globe as GlobeGlyph,
  HalfMoon as HalfMoonGlyph,
  Journal as JournalGlyph,
  Laptop as LaptopGlyph,
  LogOut as LogOutGlyph,
  MapPin as MapPinGlyph,
  MediaImage as MediaImageGlyph,
  Microphone as MicrophoneGlyph,
  Minus as MinusGlyph,
  MoreHoriz as MoreHorizGlyph,
  MoreVert as MoreVertGlyph,
  MultiBubble as MultiBubbleGlyph,
  NavArrowDown as NavArrowDownGlyph,
  NavArrowLeft as NavArrowLeftGlyph,
  NavArrowRight as NavArrowRightGlyph,
  NavArrowUp as NavArrowUpGlyph,
  OpenBook as OpenBookGlyph,
  OpenSelectHandGesture as OpenSelectHandGestureGlyph,
  Page as PageGlyph,
  PageSearch as PageSearchGlyph,
  Pin as PinGlyph,
  PinSlash as PinSlashGlyph,
  PinSolid as PinSolidGlyph,
  Plus as PlusGlyph,
  Puzzle as PuzzleGlyph,
  Quote as QuoteGlyph,
  Redo as RedoGlyph,
  RefreshDouble as RefreshDoubleGlyph,
  Refresh as RefreshGlyph,
  Restart as RestartGlyph,
  Search as SearchGlyph,
  Settings as SettingsGlyph,
  ShareAndroid as ShareAndroidGlyph,
  ShareIos as ShareIosGlyph,
  Sparks as SparksGlyph,
  SunLight as SunLightGlyph,
  TaskList as TaskListGlyph,
  Terminal as TerminalGlyph,
  TextBox as TextBoxGlyph,
  Text as TextGlyph,
  Trash as TrashGlyph,
  Undo as UndoGlyph,
  User as UserGlyph,
  Voice as VoiceGlyph,
  Wallet as WalletGlyph,
  WarningTriangle as WarningTriangleGlyph,
  Wind as WindGlyph,
  WrapText as WrapTextGlyph,
  XmarkCircle as XmarkCircleGlyph,
  Xmark as XmarkGlyph,
  ZoomIn as ZoomInGlyph,
  ZoomOut as ZoomOutGlyph,
} from 'iconoir-react';
import { type ComponentType, createElement, type SVGProps } from 'react';
import type { MapTurn } from '../../src/interaction/map';

/** An icon as Astryx's Icon, its menus and its SideNav take one: a component drawing an SVG. */
export type AppIcon = ComponentType<SVGProps<SVGSVGElement>>;

/**
 * One Iconoir icon as the app draws it. Iconoir's components carry no class, so each gets `iconoir-<name>`, which a
 * stylesheet rule or a test can find it by. Iconoir sizes itself 1.5em; an icon drawn bare, outside Astryx's Icon
 * (which sizes it through its own class), is 24px instead, the size the stylesheet was written for.
 */
function iconoir(Glyph: AppIcon, name: string): AppIcon {
  const mark = `iconoir-${name}`;
  function AppGlyph({ className, ...props }: SVGProps<SVGSVGElement>) {
    return createElement(Glyph, {
      width: 24,
      height: 24,
      className: className ? `${mark} ${className}` : mark,
      ...props,
    });
  }
  AppGlyph.displayName = `Iconoir(${name})`;
  return AppGlyph;
}

// The app's icons, from Iconoir (https://iconoir.com), named as Iconoir names them. A new icon is added here, not
// imported from iconoir-react in a view, so every icon carries its class.
export const Activity = iconoir(ActivityGlyph, 'activity');
export const AppWindow = iconoir(AppWindowGlyph, 'app-window');
export const ArrowUp = iconoir(ArrowUpGlyph, 'arrow-up');
export const Attachment = iconoir(AttachmentGlyph, 'attachment');
export const Brain = iconoir(BrainGlyph, 'brain');
export const Bug = iconoir(BugGlyph, 'bug');
export const ChatBubble = iconoir(ChatBubbleGlyph, 'chat-bubble');
export const ChatBubbleQuestion = iconoir(ChatBubbleQuestionGlyph, 'chat-bubble-question');
export const ChatPlusIn = iconoir(ChatPlusInGlyph, 'chat-plus-in');
export const Check = iconoir(CheckGlyph, 'check');
export const ClockRotateRight = iconoir(ClockRotateRightGlyph, 'clock-rotate-right');
export const Code = iconoir(CodeGlyph, 'code');
export const Copy = iconoir(CopyGlyph, 'copy');
export const Crop = iconoir(CropGlyph, 'crop');
export const Cube = iconoir(CubeGlyph, 'cube');
export const DesignPencil = iconoir(DesignPencilGlyph, 'design-pencil');
export const Download = iconoir(DownloadGlyph, 'download');
export const EditPencil = iconoir(EditPencilGlyph, 'edit-pencil');
export const Eye = iconoir(EyeGlyph, 'eye');
export const Folder = iconoir(FolderGlyph, 'folder');
export const GitBranch = iconoir(GitBranchGlyph, 'git-branch');
export const GitCompare = iconoir(GitCompareGlyph, 'git-compare');
export const GitFork = iconoir(GitForkGlyph, 'git-fork');
export const Globe = iconoir(GlobeGlyph, 'globe');
export const HalfMoon = iconoir(HalfMoonGlyph, 'half-moon');
export const Journal = iconoir(JournalGlyph, 'journal');
export const Laptop = iconoir(LaptopGlyph, 'laptop');
export const LogOut = iconoir(LogOutGlyph, 'log-out');
export const MediaImage = iconoir(MediaImageGlyph, 'media-image');
export const Microphone = iconoir(MicrophoneGlyph, 'microphone');
export const Minus = iconoir(MinusGlyph, 'minus');
export const MoreHoriz = iconoir(MoreHorizGlyph, 'more-horiz');
export const MoreVert = iconoir(MoreVertGlyph, 'more-vert');
export const MultiBubble = iconoir(MultiBubbleGlyph, 'multi-bubble');
export const NavArrowDown = iconoir(NavArrowDownGlyph, 'nav-arrow-down');
export const NavArrowLeft = iconoir(NavArrowLeftGlyph, 'nav-arrow-left');
export const NavArrowRight = iconoir(NavArrowRightGlyph, 'nav-arrow-right');
export const NavArrowUp = iconoir(NavArrowUpGlyph, 'nav-arrow-up');
export const OpenBook = iconoir(OpenBookGlyph, 'open-book');
export const OpenSelectHandGesture = iconoir(OpenSelectHandGestureGlyph, 'open-select-hand-gesture');
export const Page = iconoir(PageGlyph, 'page');
export const PageSearch = iconoir(PageSearchGlyph, 'page-search');
export const Pin = iconoir(PinGlyph, 'pin');
export const PinSlash = iconoir(PinSlashGlyph, 'pin-slash');
export const PinSolid = iconoir(PinSolidGlyph, 'pin-solid');
export const Plus = iconoir(PlusGlyph, 'plus');
export const Puzzle = iconoir(PuzzleGlyph, 'puzzle');
export const Quote = iconoir(QuoteGlyph, 'quote');
export const Redo = iconoir(RedoGlyph, 'redo');
export const Refresh = iconoir(RefreshGlyph, 'refresh');
export const RefreshDouble = iconoir(RefreshDoubleGlyph, 'refresh-double');
export const Restart = iconoir(RestartGlyph, 'restart');
export const Search = iconoir(SearchGlyph, 'search');
export const Settings = iconoir(SettingsGlyph, 'settings');
export const ShareAndroid = iconoir(ShareAndroidGlyph, 'share-android');
export const ShareIos = iconoir(ShareIosGlyph, 'share-ios');
export const Sparks = iconoir(SparksGlyph, 'sparks');
export const SunLight = iconoir(SunLightGlyph, 'sun-light');
export const TaskList = iconoir(TaskListGlyph, 'task-list');
export const Terminal = iconoir(TerminalGlyph, 'terminal');
export const Text = iconoir(TextGlyph, 'text');
export const TextBox = iconoir(TextBoxGlyph, 'text-box');
export const Trash = iconoir(TrashGlyph, 'trash');
export const Undo = iconoir(UndoGlyph, 'undo');
export const User = iconoir(UserGlyph, 'user');
export const Voice = iconoir(VoiceGlyph, 'voice');
export const Wallet = iconoir(WalletGlyph, 'wallet');
export const WarningTriangle = iconoir(WarningTriangleGlyph, 'warning-triangle');
export const Wind = iconoir(WindGlyph, 'wind');
export const WrapText = iconoir(WrapTextGlyph, 'wrap-text');
export const Xmark = iconoir(XmarkGlyph, 'xmark');
export const XmarkCircle = iconoir(XmarkCircleGlyph, 'xmark-circle');
export const ZoomIn = iconoir(ZoomInGlyph, 'zoom-in');
export const ZoomOut = iconoir(ZoomOutGlyph, 'zoom-out');

/**
 * A window with its sidebar: a rounded frame, the sidebar's edge and three rows in it, as the Mac's own sidebar button
 * draws it. Iconoir's sidebar icons carry an arrow that flips with the state; a Mac app shows the same glyph open or
 * closed, so this one is drawn here, in Iconoir's 24px grid and 1.5 stroke.
 */
function SidebarGlyph(props: SVGProps<SVGSVGElement>) {
  const line = { strokeLinecap: 'round' as const };
  return createElement(
    'svg',
    { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, ...props },
    createElement('rect', { x: 3, y: 4.5, width: 18, height: 15, rx: 3 }),
    createElement('path', { d: 'M9.5 4.5v15' }),
    createElement('path', { d: 'M5.75 8.25h1.5M5.75 10.75h1.5M5.75 13.25h1.5', ...line }),
  );
}

export const Sidebar = iconoir(SidebarGlyph, 'sidebar');

/**
 * Half a sun on the horizon under an arrow: up for sunrise, down for sunset. Iconoir has neither, so they are drawn
 * here, in its 24px grid and 1.5 stroke.
 */
const sunGlyph = (arrowhead: string) => (props: SVGProps<SVGSVGElement>) =>
  createElement(
    'svg',
    {
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.5,
      strokeLinecap: 'round' as const,
      strokeLinejoin: 'round' as const,
      ...props,
    },
    createElement('path', { d: 'M2 19h20M7 19a5 5 0 0 1 10 0' }),
    createElement('path', { d: 'M4.2 11.2l1.4 1.4M19.8 11.2l-1.4 1.4' }),
    createElement('path', { d: `M12 3v7${arrowhead}` }),
  );

export const Sunrise = iconoir(sunGlyph('M9 6l3-3 3 3'), 'sunrise');
export const Sunset = iconoir(sunGlyph('M9 7l3 3 3-3'), 'sunset');

/** One path in Iconoir's 24px grid and 1.5 stroke. */
const pathGlyph = (d: string) => (props: SVGProps<SVGSVGElement>) =>
  createElement(
    'svg',
    {
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.5,
      strokeLinecap: 'round' as const,
      strokeLinejoin: 'round' as const,
      ...props,
    },
    createElement('path', { d }),
  );

/**
 * The arrow beside each step of a route. Iconoir's own turn icons are too busy at the size of a line of text, so these
 * are drawn here; arriving is its map pin.
 */
export const TURN_ICONS: Record<MapTurn, AppIcon> = {
  depart: iconoir(pathGlyph('M12 21v-8M12 13a4 4 0 1 0 0-8 4 4 0 0 0 0 8z'), 'turn-depart'),
  left: iconoir(pathGlyph('M18 20v-7a4 4 0 0 0-4-4H5M9 13L5 9l4-4'), 'turn-left'),
  right: iconoir(pathGlyph('M6 20v-7a4 4 0 0 1 4-4h9M15 13l4-4-4-4'), 'turn-right'),
  straight: iconoir(pathGlyph('M12 20V4M7 9l5-5 5 5'), 'turn-straight'),
  uturn: iconoir(pathGlyph('M18 20V9a5 5 0 0 0-10 0v8M4 13l4 4 4-4'), 'turn-uturn'),
  roundabout: iconoir(
    pathGlyph('M9.5 21v-5M9.5 16a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9zM14 11.5h7M18 8.5l3 3-3 3'),
    'turn-roundabout',
  ),
  merge: iconoir(pathGlyph('M12 4v7c0 4-5 4-5 9M12 11c0 4 5 4 5 9M8 8l4-4 4 4'), 'turn-merge'),
  arrive: iconoir(MapPinGlyph, 'turn-arrive'),
};

/** An icon with nothing in it: the room a tick takes, for a menu's rows without one, so every label starts on one edge. */
function BlankGlyph(props: SVGProps<SVGSVGElement>) {
  return createElement('svg', { viewBox: '0 0 24 24', fill: 'none', ...props });
}

export const Blank = iconoir(BlankGlyph, 'blank');
