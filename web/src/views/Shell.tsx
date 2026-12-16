import { AppShell } from '@astryxdesign/core/AppShell';
import { DropdownMenu, DropdownMenuItem } from '@astryxdesign/core/DropdownMenu';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import {
  SideNav,
  SideNavHeading,
  SideNavItem,
  type SideNavRenderMode,
  SideNavSection,
  useSideNavCollapse,
  useSideNavRenderMode,
} from '@astryxdesign/core/SideNav';
import { TextInput } from '@astryxdesign/core/TextInput';
import { type ReactNode, useId, useState } from 'react';
import { type AvatarMark, accountFor, type Client, GEAR_LABEL, type GEAR_MENU, gearHolds, gearItems } from '../foot';
import {
  Activity,
  type AppIcon,
  Brain,
  ChatPlusIn,
  ClockRotateRight,
  Folder,
  Laptop,
  LogOut,
  MoreHoriz,
  MultiBubble,
  NavArrowDown,
  NavArrowRight,
  Settings,
  User,
} from '../icons';
import { foldedDayLabel, type RecentItem, recentGroups } from '../recent';
import { type Route, routePath } from '../router';
import { renameBlurCancels } from '../sessions';
import { disclosure, useCollapsible } from '../sidebar';
import { Logo, type LogoSize } from './Logo';
import { RisingBanner, saveAndClose, usePending } from './page';
import { rowMenu } from './Sessions';

/**
 * The pages, with Iconoir icons (icons.ts), like every icon of the app's own. Each is passed as a component, not an element, so Astryx sizes and colours it as it does its own (and a selected row's
 * icon follows the row). Settings and Health are not here: the gear in the sidebar's foot opens them.
 */
const NAV: [Route['page'], string, AppIcon][] = [
  ['home', 'New', ChatPlusIn],
  ['sessions', 'Conversations', MultiBubble],
  ['projects', 'Projects', Folder],
  ['memory', 'Memory', Brain],
];

/** The icons of the gear's pages, in its menu. */
const GEAR_ICON: Record<(typeof GEAR_MENU)[number]['page'], AppIcon> = { settings: Settings, health: Activity };

/**
 * The heading logo's size: 26px where the sidebar has room (the wide sidebar and the phone's drawer), 32px in the
 * 48px rail and on the phone's top bar, which stays one slim row.
 */
const headingLogoSize = (mode: SideNavRenderMode, collapsed: boolean): LogoSize =>
  collapsed || mode === 'topbar' ? 'sm' : 'md';

/**
 * The sidebar's heading: the logo spelling the name, its Q the logo's letter, linking home. The name is still the
 * link's text, for screen readers; the stylesheet hides it from sight. SideNav draws its header in three places (the
 * wide sidebar, the phone's top bar and the drawer), and only the phone bar has room to name the open conversation, so
 * the title is added there alone. It sits in its own element so one long line truncates instead of widening the bar.
 * In the collapsed rail Astryx shows the logo alone, still linking home, with the name as its label, so the logo is
 * the letter alone there. While `working` (the open conversation is busy) the logo's topknot nods.
 */
export function ShellHeading({ title, working = false }: { title?: string; working?: boolean }): ReactNode {
  const mode = useSideNavRenderMode();
  const collapsed = useSideNavCollapse().isCollapsed;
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
}

/** The ⋯ button of a conversation's Recent row, found by comparing ids rather than by a selector made of one. */
function recentMenuButton(id: string): HTMLElement | undefined {
  const link = [...document.querySelectorAll<HTMLElement>('a.shell-recent-title')].find(
    (a) => a.getAttribute('data-recent') === id,
  );
  return link?.parentElement?.querySelector<HTMLElement>('.shell-recent-more') ?? undefined;
}

/**
 * A Recent row's new title, typed in place of the row: Enter saves, Esc or going elsewhere cancels, as a row's Rename
 * does on the Conversations page. Closed with Enter or Esc, the focus goes back to the row's ⋯.
 */
function RecentRename({
  item,
  rename,
  onClose,
}: {
  item: RecentItem;
  rename: RecentMenu['rename'];
  onClose: () => void;
}): ReactNode {
  const [title, setTitle] = useState(item.title);
  const [saving, runSave] = usePending();
  const close = (refocus: boolean) => {
    onClose();
    // The row is drawn again after this, with its ⋯; the focus goes there once it is.
    if (refocus) requestAnimationFrame(() => recentMenuButton(item.id)?.focus());
  };
  const save = () => {
    if (!title.trim() || saving) return;
    // A failure is on the page's error line already; the field stays open with the title.
    saveAndClose(
      runSave,
      () => rename(item.id, title.trim()),
      () => close(true),
    ).catch(() => {});
  };
  return (
    <form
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
        onChange={setTitle}
        isReadOnly={saving}
        hasAutoFocus
        onKeyDown={(e) => {
          if (e.key !== 'Escape') return;
          // Esc is the field's own here: it closes neither the phone's drawer nor a dialog.
          e.preventDefault();
          e.stopPropagation();
          close(true);
        }}
      />
    </form>
  );
}

/**
 * One conversation's row under Recent: its title, one line long, from where the day labels start, then its ⋯ menu,
 * the Conversations page's own. A conversation not saved yet (just started) has no menu: there is nothing to rename,
 * pin or delete until it is.
 */
function RecentRow({ item, currentId, menu }: { item: RecentItem; currentId?: string; menu?: RecentMenu }): ReactNode {
  const [renaming, setRenaming] = useState(false);
  if (renaming && menu) return <RecentRename item={item} rename={menu.rename} onClose={() => setRenaming(false)} />;
  const saved = item.updated !== undefined;
  return (
    <SideNavItem
      label={item.title}
      href={routePath({ page: 'conversation', id: item.id })}
      isSelected={item.id === currentId}
      className="shell-recent-title"
      data-recent={item.id}
      actions={menu && saved ? <RecentRowMenu item={item} menu={menu} onRename={() => setRenaming(true)} /> : undefined}
    />
  );
}

/**
 * A Recent row's ⋯: a quiet icon button, shown while the row is pointed at or has the keyboard (app.css), opening the
 * row menu the Conversations page has.
 */
function RecentRowMenu({
  item,
  menu,
  onRename,
}: {
  item: RecentItem;
  menu: RecentMenu;
  onRename: () => void;
}): ReactNode {
  return (
    <DropdownMenu
      placement="below"
      alignment="end"
      items={rowMenu(item, {
        pinned: item.pinned === true,
        deleting: menu.deleting,
        onRename,
        onInspect: menu.preview,
        onDelete: menu.remove,
        onPin: (c, pinned) => menu.pin(c.id, pinned),
      })}
      renderTrigger={(trigger) => (
        <IconButton
          className="shell-recent-more"
          variant="ghost"
          size="sm"
          label={`More for ${item.title}`}
          icon={<Icon icon={MoreHoriz} />}
          {...trigger}
        />
      )}
    />
  );
}

/** Recent's conversations, the id of the open one among them, and what their ⋯ menus do. */
interface RecentProps {
  recent: RecentItem[];
  currentId?: string;
  menu?: RecentMenu;
}

/**
 * Recent in the wide sidebar and the phone's drawer: the pinned conversations under Pinned, then the rest under labels
 * for the day each was last saved (Today, Last 7 days, Older), as Astryx titles a section. No "Recent" heading sits
 * over them: the first label heads the list, and it is also the button that opens and closes the whole list, since
 * Astryx's sections cannot fold.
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
        {!list.isCollapsed &&
          groups.map((group, i) => (
            <SideNavSection
              key={group.label}
              title={group.label}
              isHeaderHidden={i === 0}
              className="shell-recent-group"
            >
              {group.items.map((c) => (
                <RecentRow key={c.id} item={c} currentId={currentId} menu={menu} />
              ))}
            </SideNavSection>
          ))}
      </div>
      {openDay && <p className="shell-recent-day">{openDay}</p>}
      {open && <RecentRow item={open} currentId={currentId} menu={menu} />}
    </div>
  );
}

/**
 * Recent in the collapsed rail: Astryx's row with children, whose icon opens the conversations beside the rail. The
 * open conversation's row is out of sight there, so Recent stands in for it as the current page, to the eye and to a
 * screen reader.
 */
function RecentRail({ recent, currentId }: RecentProps): ReactNode {
  const standsIn = recent.some((c) => c.id === currentId);
  return (
    <SideNavItem
      label="Recent"
      icon={ClockRotateRight}
      className="shell-recent"
      isSelected={standsIn}
      // Astryx sets aria-current for a selected row only outside the rail; the rail's flyout button needs it too.
      aria-current={standsIn ? 'page' : undefined}
    >
      {recent.map((c) => (
        <SideNavItem
          key={c.id}
          label={c.title}
          href={routePath({ page: 'conversation', id: c.id })}
          isSelected={c.id === currentId}
        />
      ))}
    </SideNavItem>
  );
}

/**
 * The conversations listed under the pages, below a line that parts the two: without it Recent ran straight on from
 * the page buttons. The rail state is read from the nav, not storage: the phone's drawer never shows the rail,
 * whatever the wide window chose.
 */
function Recent(props: RecentProps): ReactNode {
  const isRail = useSideNavCollapse().isCollapsed;
  return (
    <>
      <hr className="shell-divider" />
      {isRail ? <RecentRail {...props} /> : <RecentSection {...props} />}
    </>
  );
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
 * The account row: the avatar and the name, opening a menu with Sign out. In the collapsed rail it is the avatar
 * alone, still named. The desktop app has no sign-in, so its account has no menu and the row is plain text.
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
    return (
      <div className="shell-account" title={isRail ? account.name : undefined}>
        {inside}
        {isRail && <span className="sr-only">{account.name}</span>}
      </div>
    );
  }
  return (
    <DropdownMenu
      placement="above"
      items={account.menu.map((item) => ({ id: item.id, label: item.label, icon: LogOut, onClick: onSignOut }))}
      renderTrigger={(trigger) => (
        <button type="button" className="shell-account" aria-label={`Account: ${account.name}`} {...trigger}>
          {inside}
        </button>
      )}
    />
  );
}

/**
 * The gear: an icon button that opens Settings and Health, which left the page list. Its rows are links, so the
 * page's own link handling opens them without a reload, as it does a sidebar row. On either page the gear is marked
 * as the current page, to the eye and to a screen reader, since no row in the list is; so is that page's row in the
 * menu, once it is open.
 */
function Gear({ current }: { current: Route['page'] }): ReactNode {
  return (
    <DropdownMenu
      placement="above"
      alignment="end"
      renderTrigger={(trigger) => (
        <IconButton
          variant="ghost"
          className="shell-gear"
          label={GEAR_LABEL}
          icon={<Icon icon={Settings} />}
          aria-current={gearHolds(current) ? 'page' : undefined}
          {...trigger}
        />
      )}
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
 * The sidebar's foot: the account row and the gear, at the bottom of the wide sidebar and of the phone's drawer, and
 * as two icons in the collapsed rail. The phone's top bar has no room for it and shows neither.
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
      <Gear current={current} />
    </div>
  );
}

/**
 * The frame around every page: Astryx's AppShell with the pages in a sidebar on a desktop window, and on a phone a top
 * bar (the name and the open conversation's title) with the same sidebar in its drawer. AppShell owns the drawer's
 * open state, its Escape key and closing it when a link is followed. On a wide window the sidebar collapses to an icon
 * rail, and Recent folds under its first day label anywhere; this browser remembers both. The phone's drawer never
 * shows the rail.
 * The sidebar's foot holds the account and the gear.
 */
export function Shell({
  current,
  notice,
  error,
  recent,
  currentId,
  recentMenu,
  title,
  working = false,
  client = 'browser',
  onSignOut,
  children,
}: {
  current: Route['page'];
  /** Where the page runs: the desktop app's account is This Mac, with no Sign out. A browser when left out. */
  client?: Client;
  /** Signs the owner out; the account's menu calls it. */
  onSignOut?: () => void;
  notice?: string;
  error?: string;
  /** The conversations listed under the pages, and the id of the open one among them. */
  recent?: RecentItem[];
  currentId?: string;
  /** What a Recent row's ⋯ menu does; without it the rows have no menu. */
  recentMenu?: RecentMenu;
  /** The open conversation's title, shown in the top bar on a phone. */
  title?: string;
  /** The open conversation is busy: the heading logo's topknot nods. */
  working?: boolean;
  children: ReactNode;
}): ReactNode {
  const sidebar = useCollapsible('sidebar');
  const nav = (
    <SideNav
      header={<ShellHeading title={title} working={working} />}
      footer={<ShellFoot current={current} client={client} onSignOut={onSignOut} />}
      collapsible={sidebar}
    >
      <SideNavSection title="Pages" isHeaderHidden>
        {NAV.map(([page, label, icon]) => (
          <SideNavItem
            key={page}
            label={label}
            icon={icon}
            href={routePath({ page } as Route)}
            isSelected={current === page}
          />
        ))}
      </SideNavSection>
      {recent && recent.length > 0 && <Recent recent={recent} currentId={currentId} menu={recentMenu} />}
    </SideNav>
  );
  const banners =
    notice || error ? (
      <>
        {notice && <RisingBanner status="info" title={notice} collapsible={false} />}
        {error && <RisingBanner status="error" title={error} role="alert" collapsible={false} />}
      </>
    ) : undefined;
  return (
    <AppShell height="fill" sideNav={nav} banner={banners} contentPadding={4}>
      {children}
    </AppShell>
  );
}
