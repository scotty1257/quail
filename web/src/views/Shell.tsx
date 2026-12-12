import { type ReactNode, useEffect, useState } from 'react';
import { Sprite } from '../pixel/Sprite';
import { Wordmark } from '../pixel/Wordmark';
import type { RecentItem } from '../recent';
import { type Route, routePath } from '../router';

const NAV: [Route['page'], string][] = [
  ['home', 'New'],
  ['sessions', 'Conversations'],
  ['projects', 'Projects'],
  ['memory', 'Memory'],
  ['settings', 'Settings'],
  ['health', 'Health'],
];

/**
 * The frame around every page: a rail on the left of a desktop window, a top bar with a drawer on a phone. The drawer
 * closes when the page changes and on Escape; on a desktop the toggle is hidden and the nav is always shown.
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
  const [open, setOpen] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new page or conversation is the trigger, not a value read inside
  useEffect(() => setOpen(false), [current, currentId]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open]);

  return (
    <div className="app">
      <aside className={open ? 'rail glass open' : 'rail glass'}>
        <div className="rail-head">
          <a className="brand scale-2" href="/" aria-label="quail home">
            <Sprite />
            <Wordmark />
          </a>
          {title && <p className="rail-title">{title}</p>}
          <button
            type="button"
            className="drawer-toggle quiet"
            aria-expanded={open}
            aria-controls="pages"
            onClick={() => setOpen(!open)}
          >
            Menu
          </button>
        </div>
        <nav id="pages" className="nav" aria-label="Pages">
          {NAV.map(([page, label]) => (
            <a key={page} href={routePath({ page } as Route)} aria-current={current === page ? 'page' : undefined}>
              {label}
            </a>
          ))}
        </nav>
        {recent && recent.length > 0 && (
          <nav className="recent" aria-label="Recent conversations">
            <h2 className="recent-head">Recent</h2>
            {recent.map((c) => (
              <a
                key={c.id}
                href={routePath({ page: 'conversation', id: c.id })}
                aria-current={c.id === currentId ? 'page' : undefined}
              >
                {c.title}
              </a>
            ))}
          </nav>
        )}
      </aside>
      <div className="main">
        {notice && <p className="connection">{notice}</p>}
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        {children}
      </div>
    </div>
  );
}
