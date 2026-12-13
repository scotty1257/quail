import { Button } from '@astryxdesign/core/Button';
import { List, ListItem } from '@astryxdesign/core/List';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { type ReactNode, useState } from 'react';
import {
  ErrorLine,
  folderName,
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
      <Text type="supporting">
        {q ? `No conversations match “${q}”.` : 'No conversations yet. Start one from New.'}
      </Text>
    );
  }
  return (
    <List hasDividers>
      {sessions.map((s) => (
        <SessionItem key={s.id} session={s} actions={actions} />
      ))}
    </List>
  );
}

/**
 * One saved conversation as a list row. Renaming opens its form in a second list item under the row: a form cannot
 * sit in ListItem's label, which is a span. `startMode` lets a static render begin in rename or confirm.
 */
export function SessionItem({
  session,
  actions,
  startMode = 'view',
}: {
  session: SessionRow;
  actions: SessionActions;
  startMode?: 'view' | 'rename' | 'confirm';
}) {
  const [mode, setMode] = useState<'view' | 'rename' | 'confirm'>(startMode);
  const [title, setTitle] = useState(session.title ?? '');
  const [saving, runSave] = usePending();
  const [deleting, runDelete] = usePending();
  return (
    <>
      <ListItem
        label={
          <a className="row-title" href={`/c/${session.id}`}>
            {session.title || 'Untitled conversation'}
          </a>
        }
        description={
          <Text type="supporting">
            {session.mode} in {folderName(session.cwd)}, {shortDate(session.updated)}
          </Text>
        }
        endContent={
          mode === 'confirm' ? (
            <span className="row-actions">
              <Text type="supporting">Delete this conversation for good?</Text>
              <Button variant="ghost" label="Keep it" onClick={() => setMode('view')} />
              <Button
                variant="destructive"
                label={deleting ? 'Deleting…' : 'Delete'}
                isDisabled={deleting}
                onClick={() => runDelete(() => actions.remove(session.id)).catch(() => {})}
              />
            </span>
          ) : (
            mode === 'view' && (
              <span className="row-actions">
                <Button variant="ghost" label="Rename" onClick={() => setMode('rename')} />
                <Button variant="destructive" label="Delete" onClick={() => setMode('confirm')} />
              </span>
            )
          )
        }
      />
      {mode === 'rename' && (
        <li className="fact-more">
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
            <TextInput label="Title" value={title} onChange={setTitle} />
            <Button type="submit" variant="primary" label={saving ? 'Saving…' : 'Save'} isDisabled={saving} />
            <Button variant="ghost" label="Cancel" onClick={() => setMode('view')} />
          </form>
        </li>
      )}
    </>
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
    <Page title="Conversations" width="wide">
      <div className="field-row">
        <TextInput type="search" label="Search conversations" value={query} onChange={onQuery} />
      </div>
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
