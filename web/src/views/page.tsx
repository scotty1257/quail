import { type ReactNode, useCallback, useEffect, useState } from 'react';
import type { Connection } from '../connection';

/** How a page asks the engine for something: Connection.request, or a fake in the tests. */
export type Request = Connection['request'];

/** A page's data as it loads: nothing yet, the data, or the sentence that says why it failed. */
export interface Loaded<T> {
  data?: T;
  error?: string;
  reload: () => void;
}

/** Loads a page's data when it opens and again on reload(); an error is kept as text to show, never thrown. */
export function useLoad<T>(load: () => Promise<T>, deps: unknown[]): Loaded<T> {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string>();
  const [tick, setTick] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the caller names what the load depends on.
  useEffect(() => {
    let live = true;
    load()
      .then((d) => {
        if (!live) return;
        setData(d);
        setError(undefined);
      })
      .catch((e: Error) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [...deps, tick]);
  return { data, error, reload: useCallback(() => setTick((t) => t + 1), []) };
}

/** A page's frame: its heading, any buttons beside it, and the body in the reading column. */
export function Page({ title, actions, children }: { title: string; actions?: ReactNode; children: ReactNode }) {
  return (
    <main className="page">
      <header className="page-head">
        <h1>{title}</h1>
        {actions && <div className="page-actions">{actions}</div>}
      </header>
      {children}
    </main>
  );
}

/** The project's folder name, the part of a path the pages show. */
export function folderName(path: string): string {
  return path.split('/').filter(Boolean).at(-1) ?? path;
}

/** A date as the pages show it: "3 Nov 2026". */
export function shortDate(ms: number): string {
  return new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}

/** An error line with a way to dismiss it. */
export function ErrorLine({ text, onDismiss }: { text?: string; onDismiss?: () => void }) {
  if (!text) return null;
  return (
    <p className="error" role="alert">
      {text}{' '}
      {onDismiss && (
        <button type="button" className="quiet" onClick={onDismiss}>
          Dismiss
        </button>
      )}
    </p>
  );
}
