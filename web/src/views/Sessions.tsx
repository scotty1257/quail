import { type ReactNode, useState } from 'react';
import {
  ErrorLine,
  folderName,
  InlineField,
  LoadError,
  Loading,
  Page,
  type Request,
  saveAndClose,
  shortDate,
  useLoad,
  usePending,
} from './page';

/** A saved conversation as sessions.list sends it. */
export interface SessionRow {
  id: string;
  mode: string;
  model: string;
  title: string | null;
  cwd: string;
  created: number;
  updated: number;
}

/** The saved conversations matching a search (or the newest, for an empty one). */
export async function findSessions(request: Request, query: string): Promise<SessionRow[]> {
  const q = query.trim();
  const reply = await request('sessions.list', q ? { query: q, limit: 50 } : { limit: 50 });
  return reply.sessions as SessionRow[];
}

export interface SessionActions {
  rename: (id: string, title: string) => Promise<void>;
  remove: (id: string) => Promise<void>;
}

/**
 * Rename and delete for the sessions page. A failure shows the engine's sentence on the page and still rejects, so
 * the row that asked keeps its form open instead of losing what the owner typed.
 */
export function sessionActions(
  request: Request,
  reload: () => void,
  setError: (error: string | undefined) => void,
): SessionActions {
  const report = (e: Error) => {
    setError(e.message);
    throw e;
  };
  return {
    rename: (sessionId, title) => request('sessions.rename', { sessionId, title }).then(reload, report),
    remove: (id) => request('sessions.delete', { sessionIds: [id] }).then(reload, report),
  };
}

/**
 * The list of saved conversations: each opens at /c/<id>, with rename and delete (which asks first). An empty list
 * says how to start one, or, for a search, that nothing matched it.
 */
export function SessionList({
  sessions,
  actions,
  query = '',
}: {
  sessions: SessionRow[];
  actions: SessionActions;
  query?: string;
}): ReactNode {
  if (!sessions.length) {
    const q = query.trim();
    return (
      <p className="empty">{q ? `No conversations match “${q}”.` : 'No conversations yet. Start one from New.'}</p>
    );
  }
  return (
    <ul className="session-list">
      {sessions.map((s) => (
        <SessionItem key={s.id} session={s} actions={actions} />
      ))}
    </ul>
  );
}

function SessionItem({ session, actions }: { session: SessionRow; actions: SessionActions }) {
  const [mode, setMode] = useState<'view' | 'rename' | 'confirm'>('view');
  const [title, setTitle] = useState(session.title ?? '');
  const [saving, runSave] = usePending();
  const [deleting, runDelete] = usePending();
  return (
    <li className="session">
      {mode === 'rename' ? (
        <form
          className="inline-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (!title.trim()) return;
            // A failure is on the page's error line already; the form stays open with the title.
            saveAndClose(
              runSave,
              () => actions.rename(session.id, title.trim()),
              () => setMode('view'),
            ).catch(() => {});
          }}
        >
          <InlineField label="Title">
            <input value={title} onChange={(e) => setTitle(e.target.value)} />
          </InlineField>
          <button type="submit" className="primary" disabled={saving}>
            {saving ? 'Saving…' : 'Save'}
          </button>
          <button type="button" className="quiet" onClick={() => setMode('view')}>
            Cancel
          </button>
        </form>
      ) : (
        <a className="session-title" href={`/c/${session.id}`}>
          {session.title || 'Untitled conversation'}
        </a>
      )}
      <p className="muted">
        {session.mode} in {folderName(session.cwd)}, {shortDate(session.updated)}
      </p>
      {mode === 'confirm' ? (
        <div className="row-actions">
          <span>Delete this conversation for good?</span>
          <button type="button" className="quiet" onClick={() => setMode('view')}>
            Keep it
          </button>
          <button
            type="button"
            className="deny"
            disabled={deleting}
            onClick={() => runDelete(() => actions.remove(session.id)).catch(() => {})}
          >
            {deleting ? 'Deleting…' : 'Delete'}
          </button>
        </div>
      ) : (
        mode === 'view' && (
          <div className="row-actions">
            <button type="button" className="quiet" onClick={() => setMode('rename')}>
              Rename
            </button>
            <button type="button" className="quiet danger" onClick={() => setMode('confirm')}>
              Delete
            </button>
          </div>
        )
      )}
    </li>
  );
}

/**
 * The sessions page: search, then the list. Opening one resumes it (the conversation page attaches or reopens). The
 * query comes from the address (?q=) and goes back to it through onQuery, so a refresh or Back keeps the search.
 */
export function SessionsPage({
  request,
  query,
  onQuery,
}: {
  request: Request;
  query: string;
  onQuery: (query: string) => void;
}): ReactNode {
  const [error, setError] = useState<string>();
  const found = useLoad(() => findSessions(request, query), [query]);
  const actions = sessionActions(request, found.reload, setError);
  return (
    <Page title="Conversations">
      <InlineField label="Search conversations">
        <input className="search" type="search" value={query} onChange={(e) => onQuery(e.target.value)} />
      </InlineField>
      <ErrorLine text={error} onDismiss={() => setError(undefined)} />
      <LoadError what="conversations" error={found.error} onRetry={found.reload} />
      {found.data ? (
        <SessionList sessions={found.data} actions={actions} query={query} />
      ) : (
        !found.error && <Loading text="Loading conversations…" />
      )}
    </Page>
  );
}
