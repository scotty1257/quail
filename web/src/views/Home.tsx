import { Button } from '@astryxdesign/core/Button';
import { Heading } from '@astryxdesign/core/Heading';
import { List, ListItem } from '@astryxdesign/core/List';
import { Selector } from '@astryxdesign/core/Selector';
import { Text } from '@astryxdesign/core/Text';
import { type ReactNode, useState } from 'react';
import { setDraft } from '../draft';
import { Suggestions } from './Brand';
import { ErrorLine, folderName, LoadError, Loading, Page, type Request, shortDate, useLoad, usePending } from './page';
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
  const [starting, run] = usePending();
  const start = (today = false) => {
    const cwd = (today ? undefined : project) || data?.roots[0];
    if (!cwd) return setError('The server has no folder to work in. Check QUAIL_PROJECTS_DIR.');
    run(() => onStart(today ? { cwd, mode: 'chat', today } : { cwd, mode })).catch((e: Error) => setError(e.message));
  };
  return (
    <Page title="New conversation">
      <form
        className="start"
        onSubmit={(e) => {
          e.preventDefault();
          start();
        }}
      >
        <Selector
          label="Mode"
          value={mode}
          onChange={(v) => v && setMode(v as typeof mode)}
          options={[
            { value: 'chat', label: 'Chat' },
            { value: 'code', label: 'Code' },
            { value: 'ask', label: 'Ask' },
          ]}
        />
        <Selector
          label="Project"
          value={project}
          onChange={(v) => setProject(v ?? '')}
          options={[
            { value: '', label: 'No project' },
            ...(data?.projects.map((p) => ({ value: p.path, label: p.name })) ?? []),
          ]}
        />
        <div className="form-row">
          <Button
            type="submit"
            variant="primary"
            label={starting ? 'Starting…' : 'Start a conversation'}
            isDisabled={!data || starting}
          />
          <Button
            variant="secondary"
            label="Today's briefing"
            isDisabled={!data || starting}
            onClick={() => start(true)}
          />
        </div>
      </form>
      <ErrorLine text={error} onDismiss={() => setError(undefined)} />
      <LoadError what="conversations" error={loaded.error} onRetry={loaded.reload} />
      {!data && !loaded.error && <Loading text="Loading conversations…" />}
      <Suggestions
        disabled={!data || starting}
        onPick={(text) => {
          setDraft(text);
          start();
        }}
      />
      {data && data.live.length > 0 && (
        <section className="page-section">
          <Heading level={2}>Running now</Heading>
          <List>
            {data.live.map((l) => (
              <ListItem
                key={l.sessionId}
                href={`/c/${l.sessionId}`}
                label={l.title || 'Untitled conversation'}
                description={
                  <Text type="supporting">
                    {l.mode} in {folderName(l.cwd)}
                    {l.busy ? ', working' : ''}
                  </Text>
                }
              />
            ))}
          </List>
        </section>
      )}
      {data && data.recent.length > 0 && (
        <section className="page-section">
          <Heading level={2}>Recent</Heading>
          <List>
            {data.recent.map((s) => (
              <ListItem
                key={s.id}
                href={`/c/${s.id}`}
                label={s.title || 'Untitled conversation'}
                description={
                  <Text type="supporting">
                    {s.mode} in {folderName(s.cwd)}, {shortDate(s.updated)}
                  </Text>
                }
              />
            ))}
          </List>
          <a className="page-link" href="/sessions">
            All conversations
          </a>
        </section>
      )}
    </Page>
  );
}
