import { AppShell } from '@astryxdesign/core/AppShell';
import { Banner } from '@astryxdesign/core/Banner';
import {
  SideNav,
  SideNavHeading,
  SideNavItem,
  SideNavSection,
  useSideNavCollapse,
  useSideNavRenderMode,
} from '@astryxdesign/core/SideNav';
import { Activity, Brain, Folder, History, type LucideIcon, MessagesSquare, Settings, SquarePen } from 'lucide-react';
import type { ReactNode } from 'react';
import type { RecentItem } from '../recent';
import { type Route, routePath } from '../router';
import { useCollapsible } from '../sidebar';
import { Bird } from './Bird';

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
 * The sidebar's heading: the bird and the name, linking home. SideNav draws its header in three places (the wide
 * sidebar, the phone's top bar and the drawer), and only the phone bar has room to name the open conversation, so
 * the title is added there alone. It sits in its own element so one long line truncates instead of widening the bar.
 * In the collapsed rail Astryx shows the bird alone, still linking home, with the name as its label.
 */
export function ShellHeading({ title }: { title?: string }): ReactNode {
  const heading = (
    <SideNavHeading heading="Quail" headingHref="/" icon={<Bird size="sm" />} className="shell-heading" />
  );
  if (useSideNavRenderMode() !== 'topbar' || !title) return heading;
  return (
    <div className="shell-phone-head">
      {heading}
      <span className="shell-title">{title}</span>
    </div>
  );
}

/**
 * Recent's row, holding the conversations: a row with children and no link of its own is a disclosure, and in the rail
 * it opens them beside its icon. While the open conversation's own row is out of sight (Recent folded, or the rail),
 * Recent stands in for it as the current page, to the eye and to a screen reader. While the list shows, only the
 * conversation is marked, so the disclosure button never claims to be the page. The rail state is read from the nav,
 * not storage: the phone's drawer never shows the rail, whatever the wide window chose.
 */
function RecentGroup({ recent, currentId }: { recent: RecentItem[]; currentId?: string }): ReactNode {
  const list = useCollapsible('recent');
  const isHidden = useSideNavCollapse().isCollapsed || list.isCollapsed;
  const standsIn = isHidden && recent.some((c) => c.id === currentId);
  return (
    <SideNavItem
      label="Recent"
      icon={History}
      className="shell-recent"
      collapsible={list}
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
 * The frame around every page: Astryx's AppShell with the pages in a sidebar on a desktop window, and on a phone a top
 * bar (the name and the open conversation's title) with the same sidebar in its drawer. AppShell owns the drawer's
 * open state, its Escape key and closing it when a link is followed. On a wide window the sidebar collapses to an icon
 * rail, and Recent folds under its row anywhere; this browser remembers both. The phone's drawer never shows the rail.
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
      {recent && recent.length > 0 && <RecentGroup recent={recent} currentId={currentId} />}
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
