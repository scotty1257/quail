import { AppShell, useAppShellMobile } from '@astryxdesign/core/AppShell';
import { DropdownMenu, DropdownMenuItem, type DropdownMenuOption } from '@astryxdesign/core/DropdownMenu';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { type UsePopoverReturn, usePopover } from '@astryxdesign/core/Popover';
import {
  SideNav,
  type SideNavCollapsibleConfig,
  SideNavHeading,
  SideNavItem,
  type SideNavRenderMode,
  SideNavSection,
  useSideNavCollapse,
  useSideNavRenderMode,
} from '@astryxdesign/core/SideNav';
import { TextInput } from '@astryxdesign/core/TextInput';
import { Tooltip } from '@astryxdesign/core/Tooltip';
import { type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { desktopBridge } from '../desktop';
import { type AvatarMark, accountFor, type Client, GEAR_LABEL, type GEAR_MENU, gearHolds, gearItems } from '../foot';
import {
  Activity,
  type AppIcon,
  Brain,
  Laptop,
  LogOut,
  MoreHoriz,
  NavArrowDown,
  NavArrowRight,
  Settings,
  Sidebar,
  User,
} from '../icons';
import type { ChatActivity } from '../live';
import type { Mode } from '../pickers';
import { foldedDayLabel, type RecentItem, recentGroups } from '../recent';
import { type Route, routePath } from '../router';
import { modeLabel, renameBlurCancels } from '../sessions';
import { disclosure, marksPage, type NavPage, PAGE_ICON, setCollapsed, useCollapsible } from '../sidebar';
import { Logo, type LogoSize } from './Logo';
import { onEscape, RisingBanner, saveAndClose, usePending } from './page';
import { useRowMenu } from './RowMenu';
import { type RenameKeeper, useKeptRename } from './renames';
import { rowMenu } from './Sessions';

/**
 * The pages, in the order the sidebar lists them. Their icons (PAGE_ICON) are passed as components, not elements, so
 * Astryx sizes them as it does its own; the row's data-page gives the icon its page's colour (app.css). Settings,
 * Memory and Health are not here: the gear in the sidebar's foot opens them.
 */
const NAV: [NavPage, string][] = [
  ['home', 'New'],
  ['sessions', 'Conversations'],
  ['projects', 'Projects'],
  ['extensions', 'Extensions'],
];

/**
 * The sidebar on a wide window: always Astryx's collapsed rail, with no button to widen it. The rail took the wide
 * sidebar's place so the transcript has the window's width; Recent opens over the chat from Conversations instead
 * (RecentPanel). The phone's drawer is drawn outside this state, so it lists everything, Recent and all.
 */
const RAIL: SideNavCollapsibleConfig = { isCollapsed: true, hasButton: false };

/**
 * The sidebar on a wide window of the desktop app: the full sidebar, each page named beside its icon and Recent listed
 * under them, as it was before the rail. On the Mac's own app the owner wanted the list in sight over the transcript's
 * extra width; a browser keeps the rail. It does not fold, so there is no choice to store.
 */
const WIDE: SideNavCollapsibleConfig = { isCollapsed: false, hasButton: false };

/** The wide window's sidebar for where the page runs: the full sidebar in the desktop app, the rail in a browser. */
export const sidebarFor = (client: Client): SideNavCollapsibleConfig => (client === 'desktop' ? WIDE : RAIL);

/** The icons of the gear's pages, in its menu. */
const GEAR_ICON: Record<(typeof GEAR_MENU)[number]['page'], AppIcon> = {
  settings: Settings,
  memory: Brain,
  health: Activity,
};

/**
 * The heading logo's size: 26px where the sidebar has room (the phone's drawer), 32px in the rail and on the phone's
 * top bar, which stays one slim row.
 */
const headingLogoSize = (mode: SideNavRenderMode, collapsed: boolean): LogoSize =>
  collapsed || mode === 'topbar' ? 'sm' : 'md';

/**
 * The desktop app's sidebar button: a round button with the sidebar glyph, as a Mac app's toolbar draws it. It hides
 * the sidebar from the sidebar's top row and brings it back from the window's top row, the same glyph either way.
 */
function SidebarToggle({ hide, className }: { hide: boolean; className?: string }): ReactNode {
  const label = hide ? 'Hide sidebar' : 'Show sidebar';
  return (
    <span className={className ? `shell-sidebar-toggle ${className}` : 'shell-sidebar-toggle'}>
      <IconButton
        variant="ghost"
        label={label}
        tooltip={label}
        icon={<Icon icon={Sidebar} size="md" />}
        onClick={() => setCollapsed('hidden', hide)}
      />
    </span>
  );
}

/**
 * The sidebar's heading: the logo spelling the name, its Q the logo's letter, linking home. The name is still the
 * link's text, for screen readers; the stylesheet hides it from sight. SideNav draws its header in three places (the
 * rail, the phone's top bar and the drawer), and only the phone bar has room to name the open conversation, so the
 * title is added there alone. It sits in its own element so one long line truncates instead of widening the bar. In
 * the rail Astryx shows the logo alone, still linking home, with the name as its label and its tooltip, so the logo
 * is the letter alone there. While `working` (the open conversation is busy) the logo's topknot nods.
 *
 * The desktop app's wide sidebar has no logo: its header is the window's top row, empty under the window's buttons,
 * with a button at its end that hides the sidebar, as a Mac app's sidebar has.
 */
export function ShellHeading({
  title,
  working = false,
  desktop = false,
}: {
  title?: string;
  working?: boolean;
  desktop?: boolean;
}): ReactNode {
  const mode = useSideNavRenderMode();
  const collapsed = useSideNavCollapse().isCollapsed;
  if (desktop && mode === 'default' && !collapsed) {
    return (
      <div className="shell-desktop-head">
        <SidebarToggle hide />
      </div>
    );
  }
  const logo = <Logo size={headingLogoSize(mode, collapsed)} word={!collapsed} working={working} />;
  const heading = <SideNavHeading heading="Quail" headingHref="/" icon={logo} className="shell-heading" />;
  if (mode !== 'topbar' || !title) return heading;
  return (
    <div className="shell-phone-head">
      {heading}
      <span className="shell-title">{title}</span>
    </div>
  );
}

/**
 * What a Recent row's ⋯ menu does: the Conversations page's row menu (rowMenu), carried out from the sidebar. Rename
 * and pin go through the saved-conversations store; Delete and Preview open the page's own dialogs, which the app
 * draws (useRecentMenu).
 */
export interface RecentMenu {
  /** Renames the conversation; rejects when the engine refuses, so the field stays open with what was typed. */
  rename: (id: string, title: string) => Promise<void>;
  /** Pins (true) or unpins (false) the conversation. */
  pin: (id: string, pinned: boolean) => void;
  /** Asks the owner, then deletes the conversation. */
  remove: (item: RecentItem) => void;
  /** Opens Preview on the conversation. */
  preview: (item: RecentItem) => void;
  /** A delete is running: Delete waits for it. */
  deleting: boolean;
  /** Keeps a title being typed when its row moves in the list or leaves it. */
  renames?: RenameKeeper;
}

/**
 * The menu the rows of Recent's panel get: Delete and Preview open a dialog over the page, so the panel closes first
 * and the dialog has the page and the focus to itself. Rename and pin happen in the row, and the panel stays open.
 */
export function closingFirst(menu: RecentMenu, close: () => void): RecentMenu {
  return {
    ...menu,
    remove: (item) => {
      close();
      menu.remove(item);
    },
    preview: (item) => {
      close();
      menu.preview(item);
    },
  };
}

/**
 * The ⋯ button of a conversation's Recent row among `rows`, found by comparing ids rather than by a selector made of
 * one. The same conversation can have rows in two lists (the drawer and the panel), so the caller names the one it
 * means.
 */
function recentMenuButton(id: string, rows: ParentNode): HTMLElement | undefined {
  const link = [...rows.querySelectorAll<HTMLElement>('a.shell-recent-title')].find(
    (a) => a.getAttribute('data-recent') === id,
  );
  return link?.parentElement?.querySelector<HTMLElement>('.shell-recent-more') ?? undefined;
}

/**
 * A Recent row's new title, typed in place of the row: Enter saves, Esc or going elsewhere cancels, as a row's Rename
 * does on the Conversations page. Closed with Enter or Esc, the focus goes back to the row's ⋯, looked for in the
 * list that held the field: the row is drawn again in the same place.
 */
export function RecentRename({
  item,
  start = item.title,
  rename,
  onTyping = () => {},
  onClose,
}: {
  item: RecentItem;
  /** The title the field starts with: what was typed in the row this one took the place of. */
  start?: string;
  rename: RecentMenu['rename'];
  /** Told what the field holds, and undefined while it saves. */
  onTyping?: (title: string | undefined) => void;
  onClose: () => void;
}): ReactNode {
  const [title, setTitle] = useState(start);
  const [refused, setRefused] = useState<string>();
  const [saving, runSave] = usePending();
  const form = useRef<HTMLFormElement>(null);
  const close = (refocus: boolean) => {
    const rows = form.current?.parentElement;
    onClose();
    // The row is drawn again after this, with its ⋯; the focus goes there once it is.
    if (refocus && rows) requestAnimationFrame(() => recentMenuButton(item.id, rows)?.focus());
  };
  const save = () => {
    if (!title.trim() || saving) return;
    setRefused(undefined);
    onTyping(undefined);
    saveAndClose(
      runSave,
      () => rename(item.id, title.trim()),
      () => close(true),
    ).catch((e: Error) => {
      setRefused(e.message);
      onTyping(title);
    });
  };
  return (
    <form
      ref={form}
      className="shell-recent-rename"
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
      onBlur={(e) => {
        const leftFor = e.relatedTarget instanceof Node ? e.relatedTarget : null;
        const cancels = renameBlurCancels({
          saving,
          stayedInside: leftFor !== null && e.currentTarget.contains(leftFor),
          pageHasFocus: document.hasFocus(),
        });
        if (cancels) close(false);
      }}
    >
      <TextInput
        label={`New title for ${item.title}`}
        isLabelHidden
        size="sm"
        value={title}
        onChange={(typed) => {
          setTitle(typed);
          onTyping(typed);
        }}
        isReadOnly={saving}
        hasAutoFocus
        // Here, not on the page: on a phone the open drawer covers the page.
        status={refused ? { type: 'error', message: refused } : undefined}
        // Esc is the field's own here: it closes neither the phone's drawer nor a dialog.
        onKeyDown={onEscape(() => close(true))}
      />
    </form>
  );
}

/**
 * One conversation's row under Recent: a dot in its mode's colour, its title, one line long, then its ⋯ menu, the
 * Conversations page's own. The dot is hidden from a screen reader, so the row's name says the mode after the title.
 * A conversation not saved yet (just started) has no menu: there is nothing to rename, pin or delete until it is.
 * Following its link calls `onPick`. A mark after the title says that it is running or waiting.
 */
function RecentRow({
  item,
  currentId,
  menu,
  onPick,
}: {
  item: RecentItem;
  currentId?: string;
  menu?: RecentMenu;
  onPick?: () => void;
}): ReactNode {
  /** The title the open rename form started with; undefined while it is shut. */
  const [renaming, setRenaming] = useState<string>();
  const typing = useRef<string>(undefined);
  const openRename = (title: string) => {
    typing.current = title;
    setRenaming(title);
  };
  useKeptRename(menu?.renames, { id: item.id, name: item.title }, () => typing.current, openRename);
  if (renaming !== undefined && menu)
    return (
      <RecentRename
        item={item}
        start={renaming}
        rename={menu.rename}
        onTyping={(title) => {
          typing.current = title;
        }}
        onClose={() => {
          typing.current = undefined;
          setRenaming(undefined);
        }}
      />
    );
  return (
    <RecentRowItem
      item={item}
      isOpen={item.id === currentId}
      // Nothing can be done to a conversation until it is saved.
      menu={item.updated === undefined ? undefined : menu}
      onRename={() => openRename(item.title)}
      onPick={onPick}
    />
  );
}

/**
 * A Recent row as it stands when it is not being renamed. A right-click anywhere on it opens its ⋯ menu, so the row is
 * wrapped in an element that hears it and has no box of its own (app.css): Astryx's row takes handlers for its link
 * alone.
 */
function RecentRowItem({
  item,
  isOpen,
  menu,
  onRename,
  onPick,
}: {
  item: RecentItem;
  isOpen: boolean;
  menu?: RecentMenu;
  onRename: () => void;
  onPick?: () => void;
}): ReactNode {
  const items = (of: RecentMenu) =>
    rowMenu(item, {
      pinned: item.pinned === true,
      deleting: of.deleting,
      onRename,
      onInspect: of.preview,
      onDelete: of.remove,
      onPin: (c, pinned) => of.pin(c.id, pinned),
      desktop: desktopBridge(),
    });
  const moreName = `More for ${item.title}`;
  const rightClick = useRowMenu(moreName, () => (menu ? items(menu) : []));
  return (
    <div className="shell-recent-row" {...(menu ? rightClick.row : {})}>
      <SideNavItem
        label={item.title}
        aria-label={item.mode && rowName(item, item.mode)}
        icon={<span className="shell-recent-dot" data-mode={item.mode} aria-hidden="true" />}
        href={routePath({ page: 'conversation', id: item.id })}
        isSelected={isOpen}
        onClick={onPick}
        className="shell-recent-title"
        data-recent={item.id}
        endContent={item.activity && <ActivityMark activity={item.activity} />}
        actions={menu && <RecentRowMenu label={moreName} items={items(menu)} />}
      />
      {menu && rightClick.menu}
    </div>
  );
}

/** A row's name for a screen reader, which reads it in place of the dot and the mark: title, mode, activity. */
const rowName = (item: RecentItem, mode: Mode): string =>
  [item.title, modeLabel(mode), item.activity && ACTIVITY_TEXT[item.activity]].filter(Boolean).join(', ');

/** What each mark says to a pointer and, after the title, to a screen reader. */
const ACTIVITY_TEXT: Record<ChatActivity, string> = { running: 'Running', waiting: 'Waiting for you' };

/**
 * A row's mark: an open ring that turns while the conversation runs, a filled diamond while it waits for an answer.
 * The shapes differ, so neither the colour nor the motion has to be seen to tell them apart.
 */
function ActivityMark({ activity }: { activity: ChatActivity }): ReactNode {
  return (
    <span className="shell-recent-mark" data-activity={activity} title={ACTIVITY_TEXT[activity]}>
      <span className="sr-only">{ACTIVITY_TEXT[activity]}</span>
    </span>
  );
}

/**
 * A Recent row's ⋯: a quiet icon button, shown while the row is pointed at or has the keyboard (app.css), opening the
 * row menu the Conversations page has.
 */
function RecentRowMenu({ label, items }: { label: string; items: DropdownMenuOption[] }): ReactNode {
  return (
    <DropdownMenu
      placement="below"
      alignment="end"
      items={items}
      renderTrigger={(trigger) => (
        <IconButton
          className="shell-recent-more"
          variant="ghost"
          size="sm"
          label={label}
          icon={<Icon icon={MoreHoriz} />}
          {...trigger}
        />
      )}
    />
  );
}

/** Recent's conversations, the id of the open one among them, what their ⋯ menus do, and what picking one does. */
interface RecentProps {
  recent: RecentItem[];
  currentId?: string;
  menu?: RecentMenu;
  /** A conversation's link was followed: the panel closes. */
  onPick?: () => void;
}

/**
 * Recent's rows under their day labels (Pinned, Today, Last 7 days, Older), each group one of Astryx's sections, which
 * Astryx titles in its quiet section style. With `firstHidden` the first group's own title is kept for a screen reader
 * alone: the drawer's fold button stands in for it.
 */
function RecentGroups({ recent, firstHidden, ...rows }: RecentProps & { firstHidden: boolean }): ReactNode {
  return recentGroups(recent, Date.now()).map((group, i) => (
    <SideNavSection
      key={group.label}
      title={group.label}
      isHeaderHidden={firstHidden && i === 0}
      className="shell-recent-group"
    >
      {group.items.map((c) => (
        <RecentRow key={c.id} item={c} {...rows} />
      ))}
    </SideNavSection>
  ));
}

/**
 * Recent in the phone's drawer: the pinned conversations under Pinned, then the rest under labels for the day each
 * was last saved (Today, Last 7 days, Older), as Astryx titles a section. No "Recent" heading sits over them: the first
 * label heads the list, and it is also the button that opens and closes the whole list, since Astryx's sections cannot
 * fold.
 * The button stands in for the first section's own header, which is hidden but still names that group for a screen
 * reader; the button's name adds that the list it folds is the recent conversations. Folded, the label stays and the
 * open conversation's own row stays under it, so the page you are on is never out of sight; nothing else stands in.
 * When that conversation is from another day than the label's, its own day label stands over it, as plain text.
 */
function RecentSection({ recent, currentId, menu }: RecentProps): ReactNode {
  const list = useCollapsible('recent');
  const listId = useId();
  const groups = recentGroups(recent, Date.now());
  const open = list.isCollapsed ? recent.find((c) => c.id === currentId) : undefined;
  const openDay = open && foldedDayLabel(groups, open.id);
  const Chevron = list.isCollapsed ? NavArrowRight : NavArrowDown;
  return (
    <div className="shell-recent">
      <button type="button" className="shell-recent-label" {...disclosure(list, listId)}>
        {groups[0]?.label}
        <span className="sr-only">, recent conversations</span>
        <Chevron className="shell-recent-chevron" aria-hidden />
      </button>
      <div id={listId} hidden={list.isCollapsed}>
        {!list.isCollapsed && <RecentGroups recent={recent} firstHidden currentId={currentId} menu={menu} />}
      </div>
      {openDay && <p className="shell-recent-day">{openDay}</p>}
      {open && <RecentRow item={open} currentId={currentId} menu={menu} />}
    </div>
  );
}

/**
 * Recent under the pages in the phone's drawer, below a line that parts the two: without it Recent ran straight on
 * from the page buttons. The rail has no room for it, so there it opens over the chat from Conversations
 * (RecentPanel). The rail state is read from the nav, not stored: the drawer is never the rail.
 */
function Recent(props: RecentProps): ReactNode {
  const isRail = useSideNavCollapse().isCollapsed;
  if (isRail) return null;
  return (
    <>
      <hr className="shell-divider" />
      <RecentSection {...props} />
    </>
  );
}

/**
 * What Recent's panel lists: the conversations under their day labels, each label shown, with their ⋯ menus, then a
 * link to the Conversations page, which has all of them, their search and their selection. With none yet it says so,
 * and still links there. Following any of its links calls `onPick`, which closes the panel.
 */
export function RecentList({ current, ...props }: RecentProps & { current: Route['page'] }): ReactNode {
  return (
    <>
      {props.recent.length > 0 ? (
        <RecentGroups {...props} firstHidden={false} />
      ) : (
        <p className="shell-recent-empty">No conversations yet.</p>
      )}
      <hr className="shell-divider" />
      <SideNavItem
        label="All conversations"
        icon={PAGE_ICON.sessions}
        data-page="sessions"
        href={routePath({ page: 'sessions' })}
        isSelected={current === 'sessions'}
        onClick={props.onPick}
      />
    </>
  );
}

/** What the rail's Conversations button needs of Recent's panel to open it and to say that it does. */
type PanelTrigger = Pick<UsePopoverReturn, 'toggle' | 'triggerRef' | 'triggerProps'>;

/**
 * One of the pages, its icon beside its label; in the rail the label names the icon and is its tooltip, and the icon
 * is Astryx's large row (36px). There Conversations is the button that opens Recent over the chat, and it stands for
 * the open conversation too, whose own row is out of sight (marksPage). In the drawer, where Recent is listed under
 * the pages, it links to its page as every other page does.
 */
function PageItem({
  page,
  label,
  current,
  panel,
}: {
  page: NavPage;
  label: string;
  current: Route['page'];
  panel?: PanelTrigger;
}): ReactNode {
  const isRail = useSideNavCollapse().isCollapsed;
  const isSelected = marksPage(page, current, isRail);
  const row = { label, icon: PAGE_ICON[page], size: isRail ? 'lg' : 'md', isSelected, 'data-page': page } as const;
  if (isRail && page === 'sessions' && panel) {
    return <SideNavItem ref={panel.triggerRef} {...row} onClick={panel.toggle} {...panel.triggerProps} />;
  }
  return <SideNavItem {...row} href={routePath({ page })} />;
}

/** Where the shell stands, as Recent's panel watches it: the page, the open conversation, and a phone's width. */
export interface PanelPlace {
  page: Route['page'];
  id?: string;
  isMobile: boolean;
}

/**
 * Whether Recent's panel, open while the shell stood at `was`, closes now it stands at `now`. Its own links close it
 * as they are followed, but a row menu's Continue, Back and Forward reach another page or conversation without one,
 * and the panel would be left over the new page. A window narrowed to a phone's has no rail: the button the panel
 * hangs from is gone.
 */
export function closesRecentPanel(was: PanelPlace, now: PanelPlace): boolean {
  if (now.isMobile) return true;
  return was.page !== now.page || was.id !== now.id;
}

/**
 * Recent over the chat, opened from the rail's Conversations: Astryx's popover beside the button, a dialog that takes
 * the focus to its first row and gives it back to the button when it closes. Escape, a press outside it and following
 * one of its links close it, and so does whatever closesRecentPanel names. It is drawn outside the rail, so its rows
 * are whole rows and not the rail's icons. A phone has no rail, so there it draws nothing: Astryx keeps a closed
 * popover's content mounted, and a second, hidden copy of every Recent row would sit in the page beside the drawer's.
 */
function RecentPanel({
  popover,
  menu,
  ...props
}: Omit<RecentProps, 'onPick'> & { popover: UsePopoverReturn; current: Route['page'] }): ReactNode {
  const { isMobile } = useAppShellMobile();
  const { hide, isOpen } = popover;
  const place: PanelPlace = { page: props.current, id: props.currentId, isMobile };
  const last = useRef(place);
  useEffect(() => {
    const was = last.current;
    last.current = place;
    if (isOpen && closesRecentPanel(was, place)) hide();
  });
  if (isMobile) return null;
  return popover.render(<RecentList {...props} menu={menu && closingFirst(menu, hide)} onPick={hide} />, {
    placement: 'end',
    alignment: 'start',
  });
}

/** The icons an avatar shows when the account has no name to take an initial from. */
const AVATAR_ICON: Record<'user' | 'laptop', AppIcon> = { user: User, laptop: Laptop };

/** The avatar: a circle with the account's initial or its icon. The name beside it, or the row's label, says who. */
function Avatar({ mark }: { mark: AvatarMark }): ReactNode {
  const Glyph = 'icon' in mark ? AVATAR_ICON[mark.icon] : undefined;
  return (
    <span className="shell-avatar" aria-hidden="true">
      {Glyph ? <Glyph className="shell-avatar-icon" aria-hidden /> : 'initial' in mark && mark.initial}
    </span>
  );
}

/**
 * A rail icon's tooltip, beside the rail as Astryx puts its rows' own. It says what the icon's name says, so it adds
 * no second description for a screen reader.
 */
function RailTip({ label, children }: { label: string; children: ReactNode }): ReactNode {
  return (
    <Tooltip content={label} placement="end" hasHoverIndication={false}>
      {children}
    </Tooltip>
  );
}

/**
 * Where the foot's menus open: above their button in the drawer, where the foot spans the width, and beside it in the
 * rail, which is narrower than the menus, so they open over the chat as Recent's panel does, their foot on the
 * button's and clear of the rail's edge (.shell-rail-menu).
 */
const footMenu = (isRail: boolean) =>
  isRail ? ({ placement: 'end', className: 'shell-rail-menu' } as const) : ({ placement: 'above' } as const);

/**
 * The account row: the avatar and the name, opening a menu with Sign out. In the rail it is the avatar alone, named
 * and with a tooltip. The desktop app has no sign-in, so its account has no menu and the row is plain text.
 */
function AccountRow({ client, isRail, onSignOut }: { client: Client; isRail: boolean; onSignOut?: () => void }) {
  const account = accountFor(client);
  const inside = (
    <>
      <Avatar mark={account.avatar} />
      {!isRail && <span className="shell-account-name">{account.name}</span>}
    </>
  );
  if (account.menu.length === 0) {
    if (!isRail) return <div className="shell-account">{inside}</div>;
    return (
      <RailTip label={account.name}>
        <div className="shell-account">
          {inside}
          <span className="sr-only">{account.name}</span>
        </div>
      </RailTip>
    );
  }
  const label = `Account: ${account.name}`;
  return (
    <DropdownMenu
      {...footMenu(isRail)}
      alignment={isRail ? 'end' : undefined}
      items={account.menu.map((item) => ({ id: item.id, label: item.label, icon: LogOut, onClick: onSignOut }))}
      renderTrigger={(trigger) => {
        const button = (
          <button type="button" className="shell-account" aria-label={label} {...trigger}>
            {inside}
          </button>
        );
        return isRail ? <RailTip label={label}>{button}</RailTip> : button;
      }}
    />
  );
}

/**
 * The gear: an icon button that opens Settings, Memory and Health, which left the page list. Its rows are links, so the
 * page's own link handling opens them without a reload, as it does a sidebar row. On either page the gear is marked
 * as the current page, to the eye and to a screen reader, since no row in the list is; so is that page's row in the
 * menu, once it is open. In the rail it has a tooltip, as every rail icon has.
 */
function Gear({ current, isRail }: { current: Route['page']; isRail: boolean }): ReactNode {
  return (
    <DropdownMenu
      {...footMenu(isRail)}
      alignment="end"
      renderTrigger={(trigger) => {
        const button = (
          <IconButton
            variant="ghost"
            size={isRail ? 'lg' : 'md'}
            className="shell-gear"
            label={GEAR_LABEL}
            icon={<Icon icon={Settings} />}
            aria-current={gearHolds(current) ? 'page' : undefined}
            {...trigger}
          />
        );
        return isRail ? <RailTip label={GEAR_LABEL}>{button}</RailTip> : button;
      }}
    >
      {gearItems(current).map((item) => (
        <DropdownMenuItem
          key={item.page}
          label={item.label}
          icon={GEAR_ICON[item.page]}
          href={item.href}
          aria-current={item.current ? 'page' : undefined}
        />
      ))}
    </DropdownMenu>
  );
}

/**
 * The sidebar's foot: the account row and the gear, at the bottom of the phone's drawer, and as two icons at the foot
 * of the rail. The phone's top bar has no room for it and shows neither.
 */
export function ShellFoot({
  current,
  client,
  onSignOut,
}: {
  current: Route['page'];
  client: Client;
  onSignOut?: () => void;
}): ReactNode {
  const mode = useSideNavRenderMode();
  const isRail = useSideNavCollapse().isCollapsed;
  if (mode === 'topbar') return null;
  return (
    <div className={isRail ? 'shell-foot shell-foot-rail' : 'shell-foot'}>
      <AccountRow client={client} isRail={isRail} onSignOut={onSignOut} />
      <Gear current={current} isRail={isRail} />
    </div>
  );
}

/** What the shell's nav shows: the open page, Recent's conversations, the phone bar's title and the foot's account. */
export interface ShellNavProps {
  current: Route['page'];
  /** Where the page runs: the desktop app's account is This Mac, with no Sign out. A browser when left out. */
  client?: Client;
  /** Signs the owner out; the account's menu calls it. */
  onSignOut?: () => void;
  /** The conversations listed under the pages, and the id of the open one among them. */
  recent?: RecentItem[];
  currentId?: string;
  /** What a Recent row's ⋯ menu does; without it the rows have no menu. */
  recentMenu?: RecentMenu;
  /** The open conversation's title, shown in the top bar on a phone. */
  title?: string;
  /** The open conversation is busy: the heading logo's topknot nods. */
  working?: boolean;
  /** Recent's panel, which the rail's Conversations opens; without it Conversations links to its page. */
  panel?: PanelTrigger;
}

/**
 * The pages, Recent and the foot, in Astryx's SideNav: the icon rail on a wide window (RAIL), and on a phone the top
 * bar and, in its drawer, the whole list.
 */
export function ShellNav({
  current,
  client = 'browser',
  onSignOut,
  recent,
  currentId,
  recentMenu,
  title,
  working = false,
  panel,
}: ShellNavProps): ReactNode {
  return (
    <SideNav
      header={<ShellHeading title={title} working={working} desktop={client === 'desktop'} />}
      footer={<ShellFoot current={current} client={client} onSignOut={onSignOut} />}
      collapsible={sidebarFor(client)}
    >
      <SideNavSection title="Pages" isHeaderHidden>
        {NAV.map(([page, label]) => (
          <PageItem key={page} page={page} label={label} current={current} panel={panel} />
        ))}
      </SideNavSection>
      {recent && recent.length > 0 && <Recent recent={recent} currentId={currentId} menu={recentMenu} />}
    </SideNav>
  );
}

/**
 * The frame around every page: Astryx's AppShell with the pages in an icon rail on a desktop window, and on a phone a
 * top bar (the name and the open conversation's title) with the whole sidebar in its drawer. AppShell owns the
 * drawer's open state, its Escape key and closing it when a link is followed. The rail has no room for Recent, so its
 * Conversations button opens Recent over the chat (RecentPanel); in the drawer Recent is listed under the pages and
 * folds under its first day label, which this browser remembers. The rail's foot, and the drawer's, hold the account
 * and the gear.
 */
export function Shell({
  notice,
  error,
  children,
  ...props
}: Omit<ShellNavProps, 'panel'> & { notice?: string; error?: string; children: ReactNode }): ReactNode {
  const panel = usePopover({
    dialogLabel: 'Recent conversations',
    closeButtonLabel: 'Close recent conversations',
    className: 'shell-recent-panel',
    padding: 2,
  });
  // Only the desktop app can hide its sidebar; a browser keeps the rail.
  const hidden = useCollapsible('hidden').isCollapsed && props.client === 'desktop';
  const banners =
    notice || error ? (
      <>
        {notice && <RisingBanner status="info" title={notice} collapsible={false} />}
        {error && <RisingBanner status="error" title={error} role="alert" collapsible={false} />}
      </>
    ) : undefined;
  return (
    <AppShell
      height="fill"
      sideNav={hidden ? undefined : <ShellNav {...props} panel={panel} />}
      banner={banners}
      contentPadding={4}
    >
      {hidden && <SidebarToggle hide={false} className="shell-reveal" />}
      {children}
      <RecentPanel
        popover={panel}
        current={props.current}
        recent={props.recent ?? []}
        currentId={props.currentId}
        menu={props.recentMenu}
      />
    </AppShell>
  );
}
