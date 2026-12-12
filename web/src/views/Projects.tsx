import { type ReactNode, useState } from 'react';
import { ErrorLine, Page, type Request, useLoad } from './page';

interface ProjectRow {
  name: string;
  path: string;
  branch: string;
  dirty: boolean;
}

/** projects.clone's params: the address, and a folder name only when one was given. */
export function cloneParams(url: string, name: string): { url: string; name?: string } {
  return name.trim() ? { url: url.trim(), name: name.trim() } : { url: url.trim() };
}

/** The repositories cloned on the server: clone by URL, open one in code mode, remove (which asks first). */
export function ProjectsPage({
  request,
  onOpen,
}: {
  request: Request;
  onOpen: (cwd: string) => Promise<void>;
}): ReactNode {
  const [url, setUrl] = useState('');
  const [name, setName] = useState('');
  const [cloning, setCloning] = useState(false);
  const [confirm, setConfirm] = useState<string>();
  const [error, setError] = useState<string>();
  const projects = useLoad(async () => (await request('projects.list', {})).projects as ProjectRow[], []);
  const fail = (e: Error) => setError(e.message);
  return (
    <Page title="Projects">
      <form
        className="inline-form"
        onSubmit={(e) => {
          e.preventDefault();
          setCloning(true);
          request('projects.clone', cloneParams(url, name))
            .then(() => {
              setUrl('');
              setName('');
              projects.reload();
            }, fail)
            .finally(() => setCloning(false));
        }}
      >
        <input
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="https://github.com/you/repo.git"
          aria-label="Repository address"
        />
        <input
          className="short"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Folder name (optional)"
          aria-label="Folder name"
        />
        <button type="submit" className="primary" disabled={!url.trim() || cloning}>
          {cloning ? 'Cloning…' : 'Clone'}
        </button>
      </form>
      <ErrorLine text={error ?? projects.error} onDismiss={() => setError(undefined)} />
      {projects.data?.length === 0 && <p className="empty">No projects yet. Clone a repository to work on it.</p>}
      <ul className="session-list">
        {projects.data?.map((p) => (
          <li key={p.name} className="session">
            <button type="button" className="link session-title" onClick={() => void onOpen(p.path).catch(fail)}>
              {p.name}
            </button>
            <p className="muted">
              {p.branch}
              {p.dirty && <span className="badge">Uncommitted changes</span>}
            </p>
            {confirm === p.name ? (
              <div className="row-actions">
                <span>Delete the clone from the server?</span>
                <button type="button" className="quiet" onClick={() => setConfirm(undefined)}>
                  Keep it
                </button>
                <button
                  type="button"
                  className="deny"
                  onClick={() => request('projects.remove', { name: p.name }).then(projects.reload, fail)}
                >
                  Delete
                </button>
              </div>
            ) : (
              <div className="row-actions">
                <button type="button" className="quiet" onClick={() => void onOpen(p.path).catch(fail)}>
                  Open in code mode
                </button>
                <button type="button" className="quiet danger" onClick={() => setConfirm(p.name)}>
                  Remove
                </button>
              </div>
            )}
          </li>
        ))}
      </ul>
    </Page>
  );
}
