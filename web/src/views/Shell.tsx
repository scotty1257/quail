import { AppShell } from '@astryxdesign/core/AppShell';
import { Banner } from '@astryxdesign/core/Banner';
import { SideNav, SideNavHeading, SideNavItem, SideNavSection, useSideNavRenderMode } from '@astryxdesign/core/SideNav';
import type { ReactNode } from 'react';
import type { RecentItem } from '../recent';
import { type Route, routePath } from '../router';
import { Bird } from './Bird';

const NAV: [Route['page'], string][] = [
  ['home', 'New'],
  ['sessions', 'Conversations'],
  ['projects', 'Projects'],
  ['memory', 'Memory'],
  ['settings', 'Settings'],
  ['health', 'Health'],
];

/**
 * The sidebar's heading: the bird and the name, linking home. SideNav draws its header in three places (the wide
 * sidebar, the phone's top bar and the drawer), and only the phone bar has room to name the open conversation, so
 * the title is added there alone. It sits in its own element so one long line truncates instead of widening the bar.
 */
export function ShellHeading({ title }: { title?: string }): ReactNode {
  const heading = <SideNavHeading heading="quail" headingHref="/" icon={<Bird size="sm" />} />;
  if (useSideNavRenderMode() !== 'topbar' || !title) return heading;
  return (
    <div className="shell-phone-head">
      {heading}
      <span className="shell-title">{title}</span>
    </div>
  );
}

/**
 * The frame around every page: Astryx's AppShell with the pages in a sidebar on a desktop window, and on a phone a top
 * bar (the name and the open conversation's title) with the same sidebar in its drawer. AppShell owns the drawer's
 * open state, its Escape key and closing it when a link is followed.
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
  const nav = (
    <SideNav header={<ShellHeading title={title} />}>
      <SideNavSection title="Pages" isHeaderHidden>
        {NAV.map(([page, label]) => (
          <SideNavItem key={page} label={label} href={routePath({ page } as Route)} isSelected={current === page} />
        ))}
      </SideNavSection>
      {recent && recent.length > 0 && (
        <SideNavSection title="Recent">
          {recent.map((c) => (
            <SideNavItem
              key={c.id}
              label={c.title}
              href={routePath({ page: 'conversation', id: c.id })}
              isSelected={c.id === currentId}
            />
          ))}
        </SideNavSection>
      )}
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
