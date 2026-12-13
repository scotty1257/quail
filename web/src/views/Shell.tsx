import { AppShell } from '@astryxdesign/core/AppShell';
import { Banner } from '@astryxdesign/core/Banner';
import {
  SideNav,
  SideNavHeading,
  SideNavItem,
  type SideNavRenderMode,
  SideNavSection,
  useSideNavCollapse,
  useSideNavRenderMode,
} from '@astryxdesign/core/SideNav';
import {
  Activity,
  Brain,
  ChevronDown,
  ChevronRight,
  Folder,
  History,
  type LucideIcon,
  MessagesSquare,
  Settings,
  SquarePen,
} from 'lucide-react';
import { type ReactNode, useId } from 'react';
import { type RecentItem, recentGroups } from '../recent';
import { type Route, routePath } from '../router';
import { disclosure, useCollapsible } from '../sidebar';
import { Bird, type BirdSize } from './Bird';

/**
 * The pages, with Lucide icons: the set Astryx's neutral theme draws its own icons from, so the strokes match. Each
 * is passed as a component, not an element, so Astryx sizes and colours it as it does its own (and a selected row's
 * icon follows the row).
 */
const NAV: [Route['page'], string, LucideIcon][] = [
  ['home', 'New', SquarePen],
  ['sessions', 'Conversations', MessagesSquare],
  ['projects', 'Projects', Folder],
  ['memory', 'Memory', Brain],
  ['settings', 'Settings', Settings],
  ['health', 'Health', Activity],
];

/**
 * The heading bird's size: 3x where the sidebar has room (the wide sidebar and the phone's drawer), 2x in the 48px
 * rail, where a 60px bird would not fit, and on the phone's top bar, which stays one slim row.
 */
const headingBirdSize = (mode: SideNavRenderMode, collapsed: boolean): BirdSize =>
  collapsed || mode === 'topbar' ? 'sm' : 'md';

/**
 * The sidebar's heading: the bird and the name, linking home. SideNav draws its header in three places (the wide
 * sidebar, the phone's top bar and the drawer), and only the phone bar has room to name the open conversation, so
 * the title is added there alone. It sits in its own element so one long line truncates instead of widening the bar.
 * In the collapsed rail Astryx shows the bird alone, still linking home, with the name as its label.
 */
export function ShellHeading({ title }: { title?: string }): ReactNode {
  const mode = useSideNavRenderMode();
  const bird = <Bird size={headingBirdSize(mode, useSideNavCollapse().isCollapsed)} />;
  const heading = <SideNavHeading heading="Quail" headingHref="/" icon={bird} className="shell-heading" />;
  if (mode !== 'topbar' || !title) return heading;
  return (
    <div className="shell-phone-head">
      {heading}
      <span className="shell-title">{title}</span>
    </div>
  );
}

/** One conversation's row under Recent: its title alone, on the pages' text line, one line long. */
function RecentRow({ item, currentId }: { item: RecentItem; currentId?: string }): ReactNode {
  return (
    <SideNavItem
      label={item.title}
      href={routePath({ page: 'conversation', id: item.id })}
      isSelected={item.id === currentId}
      className="shell-recent-title"
    />
  );
}

/**
 * Recent in the wide sidebar and the phone's drawer: a quiet label, as Astryx titles a section, that opens and closes
 * the conversations under it, which are grouped by the day each was last saved. Astryx's sections cannot fold, so the
 * label is quail's own button. Folded, the open conversation's own row stays under the label, so the page you are on
 * is never out of sight; nothing else stands in for it.
 */
function RecentSection({ recent, currentId }: { recent: RecentItem[]; currentId?: string }): ReactNode {
  const list = useCollapsible('recent');
  const listId = useId();
  const open = list.isCollapsed ? recent.find((c) => c.id === currentId) : undefined;
  const Chevron = list.isCollapsed ? ChevronRight : ChevronDown;
  return (
    <div className="shell-recent">
      <button type="button" className="shell-recent-label" {...disclosure(list, listId)}>
        Recent
        <Chevron className="shell-recent-chevron" aria-hidden />
      </button>
      <div id={listId} hidden={list.isCollapsed}>
        {!list.isCollapsed &&
          recentGroups(recent, Date.now()).map((group) => (
            <SideNavSection key={group.label} title={group.label} className="shell-recent-group">
              {group.items.map((c) => (
                <RecentRow key={c.id} item={c} currentId={currentId} />
              ))}
            </SideNavSection>
          ))}
      </div>
      {open && <RecentRow item={open} currentId={currentId} />}
    </div>
  );
}

/**
 * Recent in the collapsed rail: Astryx's row with children, whose icon opens the conversations beside the rail. The
 * open conversation's row is out of sight there, so Recent stands in for it as the current page, to the eye and to a
 * screen reader.
 */
function RecentRail({ recent, currentId }: { recent: RecentItem[]; currentId?: string }): ReactNode {
  const standsIn = recent.some((c) => c.id === currentId);
  return (
    <SideNavItem
      label="Recent"
      icon={History}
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
 * The conversations listed under the pages. The rail state is read from the nav, not storage: the phone's drawer never
 * shows the rail, whatever the wide window chose.
 */
function Recent(props: { recent: RecentItem[]; currentId?: string }): ReactNode {
  return useSideNavCollapse().isCollapsed ? <RecentRail {...props} /> : <RecentSection {...props} />;
}

/**
 * The frame around every page: Astryx's AppShell with the pages in a sidebar on a desktop window, and on a phone a top
 * bar (the name and the open conversation's title) with the same sidebar in its drawer. AppShell owns the drawer's
 * open state, its Escape key and closing it when a link is followed. On a wide window the sidebar collapses to an icon
 * rail, and Recent folds under its label anywhere; this browser remembers both. The phone's drawer never shows the rail.
 */
export function Shell({
  current,
  notice,
  error,
  recent,
  currentId,
  title,
  children,
}: {
  current: Route['page'];
  notice?: string;
  error?: string;
  /** The conversations listed under the pages, and the id of the open one among them. */
  recent?: RecentItem[];
  currentId?: string;
  /** The open conversation's title, shown in the top bar on a phone. */
  title?: string;
  children: ReactNode;
}): ReactNode {
  const sidebar = useCollapsible('sidebar');
  const nav = (
    <SideNav header={<ShellHeading title={title} />} collapsible={sidebar}>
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
      {recent && recent.length > 0 && <Recent recent={recent} currentId={currentId} />}
    </SideNav>
  );
  const banners =
    notice || error ? (
      <>
        {notice && <Banner status="info" title={notice} collapsible={false} />}
        {error && <Banner status="error" title={error} role="alert" collapsible={false} />}
      </>
    ) : undefined;
  return (
    <AppShell height="fill" sideNav={nav} banner={banners} contentPadding={4}>
      {children}
    </AppShell>
  );
}
