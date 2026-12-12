import { type ReactNode, useState } from 'react';
import { ErrorLine, folderName, Page, type Request, shortDate, useLoad } from './page';
import type { SessionRow } from './Sessions';

interface Live {
  sessionId: string;
  mode: string;
  title: string | null;
  cwd: string;
  busy: boolean;
}

interface HomeData {
  roots: string[];
  live: Live[];
  recent: SessionRow[];
  projects: { name: string; path: string }[];
}

/**
 * Where a visit starts: a new conversation (mode, and a project or plain chat), the conversations running now, and
 * the recent ones.
 */
export function HomePage({
  request,
  onStart,
}: {
  request: Request;
  onStart: (o: { cwd: string; mode: 'chat' | 'code' | 'ask'; today?: boolean }) => Promise<void>;
}): ReactNode {
  const [mode, setMode] = useState<'chat' | 'code' | 'ask'>('chat');
  const [project, setProject] = useState('');
  const [error, setError] = useState<string>();
  const loaded = useLoad<HomeData>(async () => {
    const [live, recent, projects] = await Promise.all([
      request('session.live', {}),
      request('sessions.list', { limit: 8 }),
      request('projects.list', {}),
    ]);
    return {
      roots: live.roots as string[],
      live: live.sessions as Live[],
      recent: recent.sessions as SessionRow[],
      projects: projects.projects as HomeData['projects'],
    };
  }, []);
  const data = loaded.data;
  const start = (today = false) => {
    const cwd = (today ? undefined : project) || data?.roots[0];
    if (!cwd) return setError('The server has no folder to work in. Check QUAIL_PROJECTS_DIR.');
    onStart(today ? { cwd, mode: 'chat', today } : { cwd, mode }).catch((e: Error) => setError(e.message));
  };
  return (
    <Page title="quail">
      <form
        className="start"
        onSubmit={(e) => {
          e.preventDefault();
          start();
        }}
      >
        <select value={mode} onChange={(e) => setMode(e.target.value as typeof mode)} aria-label="Mode">
          <option value="chat">Chat</option>
          <option value="code">Code</option>
          <option value="ask">Ask</option>
        </select>
        <select value={project} onChange={(e) => setProject(e.target.value)} aria-label="Project">
          <option value="">No project</option>
          {data?.projects.map((p) => (
            <option key={p.path} value={p.path}>
              {p.name}
            </option>
          ))}
        </select>
        <button type="submit" className="primary" disabled={!data}>
          Start a conversation
        </button>
        <button type="button" disabled={!data} onClick={() => start(true)}>
          Today's briefing
        </button>
      </form>
      <ErrorLine text={error ?? loaded.error} onDismiss={() => setError(undefined)} />
      {data && data.live.length > 0 && (
        <section className="settings-section">
          <h2>Running now</h2>
          <ul className="plain-list">
            {data.live.map((l) => (
              <li key={l.sessionId}>
                <a href={`/c/${l.sessionId}`}>{l.title || 'Untitled conversation'}</a>{' '}
                <span className="muted">
                  {l.mode} in {folderName(l.cwd)}
                  {l.busy ? ', working' : ''}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
      {data && data.recent.length > 0 && (
        <section className="settings-section">
          <h2>Recent</h2>
          <ul className="plain-list">
            {data.recent.map((s) => (
              <li key={s.id}>
                <a href={`/c/${s.id}`}>{s.title || 'Untitled conversation'}</a>{' '}
                <span className="muted">
                  {s.mode} in {folderName(s.cwd)}, {shortDate(s.updated)}
                </span>
              </li>
            ))}
          </ul>
          <a href="/sessions">All conversations</a>
        </section>
      )}
    </Page>
  );
}
