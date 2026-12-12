import { type ReactNode, useState } from 'react';
import { ErrorLine, InlineField, LoadError, Loading, Page, type Request, useLoad, usePending } from './page';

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

/** One cloned repository: open it in code mode, or remove the clone after asking. */
function ProjectItem({
  project,
  onOpen,
  onRemove,
}: {
  project: ProjectRow;
  onOpen: () => Promise<void>;
  onRemove: () => Promise<void>;
}) {
  const [confirming, setConfirming] = useState(false);
  const [opening, runOpen] = usePending();
  const [removing, runRemove] = usePending();
  const open = () => void runOpen(onOpen);
  return (
    <li className="session">
      <button type="button" className="link session-title" disabled={opening} onClick={open}>
        {project.name}
      </button>
      <p className="muted">
        {project.branch}
        {project.dirty && <span className="badge">Uncommitted changes</span>}
      </p>
      {confirming ? (
        <div className="row-actions">
          <span>Remove the clone from the server?</span>
          <button type="button" className="quiet" onClick={() => setConfirming(false)}>
            Keep it
          </button>
          <button type="button" className="deny" disabled={removing} onClick={() => void runRemove(onRemove)}>
            {removing ? 'Removing…' : 'Remove'}
          </button>
        </div>
      ) : (
        <div className="row-actions">
          <button type="button" className="quiet" disabled={opening} onClick={open}>
            {opening ? 'Opening…' : 'Open in code mode'}
          </button>
          <button type="button" className="quiet danger" onClick={() => setConfirming(true)}>
            Remove
          </button>
        </div>
      )}
    </li>
  );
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
  const [error, setError] = useState<string>();
  const projects = useLoad(async () => (await request('projects.list', {})).projects as ProjectRow[], []);
  const fail = (e: Error) => setError(e.message);
  return (
    <Page title="Projects">
      <form
        className="inline-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (cloning) return;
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
        <InlineField label="Repository address">
          <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://github.com/you/repo.git" />
        </InlineField>
        <InlineField label="Folder name (optional)">
          <input className="short" value={name} onChange={(e) => setName(e.target.value)} placeholder="repo-2" />
        </InlineField>
        <button type="submit" className="primary" disabled={!url.trim() || cloning}>
          {cloning ? 'Cloning…' : 'Clone'}
        </button>
      </form>
      <ErrorLine text={error} onDismiss={() => setError(undefined)} />
      <LoadError what="projects" error={projects.error} onRetry={projects.reload} />
      {!projects.data && !projects.error && <Loading text="Loading projects…" />}
      {projects.data?.length === 0 && <p className="empty">No projects yet. Clone a repository to work on it.</p>}
      <ul className="session-list">
        {projects.data?.map((p) => (
          <ProjectItem
            key={p.name}
            project={p}
            onOpen={() => onOpen(p.path).catch(fail)}
            onRemove={() => request('projects.remove', { name: p.name }).then(projects.reload, fail)}
          />
        ))}
      </ul>
    </Page>
  );
}
