import { type ReactNode, useState } from 'react';
import { ErrorLine, folderName, Page, type Request, shortDate, useLoad } from './page';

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

/** The list of saved conversations: each opens at /c/<id>, with rename and delete (which asks first). */
export function SessionList({ sessions, actions }: { sessions: SessionRow[]; actions: SessionActions }): ReactNode {
  if (!sessions.length) return <p className="empty">No conversations match.</p>;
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
  return (
    <li className="session">
      {mode === 'rename' ? (
        <form
          className="inline-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (title.trim()) void actions.rename(session.id, title.trim()).then(() => setMode('view'));
          }}
        >
          <input value={title} onChange={(e) => setTitle(e.target.value)} aria-label="Title" />
          <button type="submit" className="primary">
            Save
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
          <button type="button" className="deny" onClick={() => void actions.remove(session.id)}>
            Delete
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

/** The sessions page: search, then the list. Opening one resumes it (the conversation page attaches or reopens). */
export function SessionsPage({ request }: { request: Request }): ReactNode {
  const [query, setQuery] = useState('');
  const [error, setError] = useState<string>();
  const found = useLoad(() => findSessions(request, query), [query]);
  const actions: SessionActions = {
    rename: (sessionId, title) =>
      request('sessions.rename', { sessionId, title }).then(found.reload, (e: Error) => setError(e.message)),
    remove: (id) =>
      request('sessions.delete', { sessionIds: [id] }).then(found.reload, (e: Error) => setError(e.message)),
  };
  return (
    <Page title="Conversations">
      <input
        className="search"
        type="search"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="Search your conversations"
        aria-label="Search conversations"
      />
      <ErrorLine text={error ?? found.error} onDismiss={() => setError(undefined)} />
      {found.data && <SessionList sessions={found.data} actions={actions} />}
    </Page>
  );
}
