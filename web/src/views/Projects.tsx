import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { List, ListItem } from '@astryxdesign/core/List';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { type ReactNode, useState } from 'react';
import { ErrorLine, LoadError, Loading, Page, type Request, useLoad, usePending } from './page';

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
export function ProjectItem({
  project,
  onOpen,
  onRemove,
  startConfirming = false,
}: {
  project: ProjectRow;
  startConfirming?: boolean;
  onOpen: () => Promise<void>;
  onRemove: () => Promise<void>;
}) {
  const [confirming, setConfirming] = useState(startConfirming);
  const [opening, runOpen] = usePending();
  const [removing, runRemove] = usePending();
  const open = () => void runOpen(onOpen);
  return (
    <ListItem
      label={
        <button type="button" className="link row-title" disabled={opening} onClick={open}>
          {project.name}
        </button>
      }
      description={
        <Text type="supporting">
          {project.branch} {project.dirty && <Badge variant="warning" label="Uncommitted changes" />}
        </Text>
      }
      endContent={
        confirming ? (
          <span className="row-actions">
            <Text type="supporting">Remove the clone from the server?</Text>
            <Button variant="ghost" label="Keep it" onClick={() => setConfirming(false)} />
            <Button
              variant="destructive"
              label={removing ? 'Removing…' : 'Remove'}
              isDisabled={removing}
              onClick={() => void runRemove(onRemove)}
            />
          </span>
        ) : (
          <span className="row-actions">
            <Button
              variant="ghost"
              label={opening ? 'Opening…' : 'Open in code mode'}
              isDisabled={opening}
              onClick={open}
            />
            <Button variant="destructive" label="Remove" onClick={() => setConfirming(true)} />
          </span>
        )
      }
    />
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
    <Page title="Projects" width="wide">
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
        <TextInput
          label="Repository address"
          value={url}
          onChange={setUrl}
          placeholder="https://github.com/you/repo.git"
        />
        <TextInput label="Folder name (optional)" value={name} onChange={setName} placeholder="repo-2" />
        <Button
          type="submit"
          variant="primary"
          label={cloning ? 'Cloning…' : 'Clone'}
          isDisabled={!url.trim() || cloning}
        />
      </form>
      <ErrorLine text={error} onDismiss={() => setError(undefined)} />
      <LoadError what="projects" error={projects.error} onRetry={projects.reload} />
      {!projects.data && !projects.error && <Loading text="Loading projects…" />}
      {projects.data?.length === 0 && <Text type="supporting">No projects yet. Clone a repository to work on it.</Text>}
      <List hasDividers>
        {projects.data?.map((p) => (
          <ProjectItem
            key={p.name}
            project={p}
            onOpen={() => onOpen(p.path).catch(fail)}
            onRemove={() => request('projects.remove', { name: p.name }).then(projects.reload, fail)}
          />
        ))}
      </List>
    </Page>
  );
}
