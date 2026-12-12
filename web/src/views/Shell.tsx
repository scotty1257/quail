import { type ReactNode, useEffect, useState } from 'react';
import { Sprite } from '../pixel/Sprite';
import { Wordmark } from '../pixel/Wordmark';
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
  children,
}: {
  current: Route['page'];
  notice?: string;
  error?: string;
  children: ReactNode;
}): ReactNode {
  const [open, setOpen] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new page is the trigger, not a value read inside
  useEffect(() => setOpen(false), [current]);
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
