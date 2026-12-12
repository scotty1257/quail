import { type ReactNode, useState } from 'react';
import { Markdown } from '../markdown';
import type { MemoryEvent, MemoryRecord, Profile } from '../shapes';
import {
  ErrorLine,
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

/** The kinds in the order the page shows them, with the heading each gets. */
const KINDS: [string, string][] = [
  ['identity', 'Who you are'],
  ['preference', 'Preferences'],
  ['relationship', 'People in your life'],
  ['routine', 'Routines'],
  ['goal', 'Goals'],
  ['project', 'Projects'],
  ['fact', 'Facts'],
];

const SOURCE_TEXT: Record<string, string> = {
  user: 'You added this',
  auto: 'Saved automatically',
  tool: 'Saved when you asked',
  import: 'Imported',
};

const SECTION_TEXT: Record<string, string> = {
  identity: 'Who you are',
  work: 'Work',
  preferences: 'Preferences',
  people: 'People',
  routines: 'Routines',
  goals: 'Goals',
};

const OP_TEXT: Record<string, string> = {
  add: 'Saved',
  edit: 'Edited',
  supersede: 'Replaced by a newer fact',
  delete: 'Forgotten',
  restore: 'Restored',
};

/** What the memory page can do; the page wires each to a data method. */
export interface MemoryActions {
  edit: (uid: string, text: string) => Promise<void>;
  forget: (uid: string) => Promise<void>;
  history: (uid: string) => Promise<MemoryEvent[]>;
}

/**
 * What quail remembers, as the owner reads it: the profile first, then the facts grouped by kind, each with where it
 * came from, when, the conversation it came from and a badge when it is sensitive. Pure: the page passes the data in.
 */
export function MemoryView({
  memories,
  profile,
  actions,
}: {
  memories: MemoryRecord[];
  profile?: Profile | null;
  actions: MemoryActions;
}): ReactNode {
  const sections = profile ? Object.entries(profile.sections).filter(([, text]) => text?.trim()) : [];
  return (
    <>
      {sections.length > 0 && (
        <section className="profile" aria-label="Profile">
          <dl>
            {sections.map(([key, text]) => (
              <div key={key}>
                <dt>{SECTION_TEXT[key] ?? key}</dt>
                <dd>{text}</dd>
              </div>
            ))}
          </dl>
        </section>
      )}
      {memories.length === 0 && <p className="empty">Nothing remembered yet. Add a fact, or just talk to quail.</p>}
      {KINDS.map(([kind, heading]) => {
        const facts = memories.filter((m) => m.kind === kind);
        if (!facts.length) return null;
        return (
          <section key={kind} className="kind">
            <h3>{heading}</h3>
            <ul className="facts">
              {facts.map((m) => (
                <Fact key={m.uid} memory={m} actions={actions} />
              ))}
            </ul>
          </section>
        );
      })}
    </>
  );
}

function Fact({ memory, actions }: { memory: MemoryRecord; actions: MemoryActions }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(memory.text);
  const [history, setHistory] = useState<MemoryEvent[]>();
  const [error, setError] = useState<string>();
  const [saving, runSave] = usePending();
  const [forgetting, runForget] = usePending();
  const run = (p: Promise<unknown>) => p.catch((e: Error) => setError(e.message));
  return (
    <li className="fact">
      {editing ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (text.trim())
              void run(
                saveAndClose(
                  runSave,
                  () => actions.edit(memory.uid, text.trim()),
                  () => setEditing(false),
                ),
              );
          }}
        >
          <InlineField label="Fact">
            <textarea className="note-field" value={text} onChange={(e) => setText(e.target.value)} />
          </InlineField>
          <div className="row-actions">
            <button type="button" className="quiet" onClick={() => setEditing(false)}>
              Cancel
            </button>
            <button type="submit" className="primary" disabled={saving}>
              {saving ? 'Saving…' : 'Save'}
            </button>
          </div>
        </form>
      ) : (
        <p className="fact-text">
          {memory.text}
          {memory.sensitive && <span className="badge sensitive">Sensitive</span>}
        </p>
      )}
      <p className="fact-meta">
        {SOURCE_TEXT[memory.source] ?? memory.source}, {shortDate(memory.created)}
        {memory.sessionId && (
          <>
            {' '}
            in <a href={`/c/${memory.sessionId}`}>this conversation</a>
          </>
        )}
      </p>
      {!editing && (
        <div className="row-actions">
          <button type="button" className="quiet" onClick={() => setEditing(true)}>
            Edit
          </button>
          <button
            type="button"
            className="quiet"
            onClick={() => void run(actions.history(memory.uid).then(setHistory))}
            aria-expanded={!!history}
          >
            History
          </button>
          <button
            type="button"
            className="quiet danger"
            disabled={forgetting}
            onClick={() => void run(runForget(() => actions.forget(memory.uid)))}
          >
            {forgetting ? 'Forgetting…' : 'Forget'}
          </button>
        </div>
      )}
      {history && (
        <ol className="history">
          {history.map((e) => (
            <li key={e.uid}>
              {OP_TEXT[e.op] ?? e.op} {shortDate(e.at)} on {e.origin}: {e.record.text}
            </li>
          ))}
        </ol>
      )}
      <ErrorLine text={error} onDismiss={() => setError(undefined)} />
    </li>
  );
}

/**
 * Edit, forget and history for the facts. A failure rejects, so the fact shows it on its own error line and an edit
 * form stays open with the text; a success reloads the page's data.
 */
export function memoryActions(request: Request, reload: () => void): MemoryActions {
  return {
    edit: (uid, text) => request('memory.edit', { uid, text }).then(reload),
    forget: (uid) => request('memory.forget', { uid }).then(reload),
    history: async (uid) => (await request('memory.history', { uid })).events as MemoryEvent[],
  };
}

interface MemoryData {
  memories: MemoryRecord[];
  profile: Profile | null;
  people: { id: number; name: string; kind: string; memories: number }[];
  episodes: { sessionId: string; title: string; summary: string; at: number }[];
}

/**
 * The memory page: loads the profile, facts, people and past conversations, and wires the actions. The search query
 * comes from the address (?q=) and goes back to it through onQuery, so a refresh or Back keeps it.
 */
export function MemoryPage({
  request,
  query,
  onQuery,
}: {
  request: Request;
  query: string;
  onQuery: (query: string) => void;
}): ReactNode {
  const [adding, setAdding] = useState('');
  const [addPending, runAdd] = usePending();
  const [undoPending, runUndo] = usePending();
  const [rebuildPending, runRebuild] = usePending();
  const [notice, setNotice] = useState<string>();
  const [error, setError] = useState<string>();
  const loaded = useLoad<MemoryData>(async () => {
    const [m, p, people, episodes] = await Promise.all([
      request('memory.list', query.trim() ? { query: query.trim() } : {}),
      request('memory.profile', {}),
      request('memory.people', {}),
      request('episodes.list', {}),
    ]);
    return {
      memories: m.memories as MemoryRecord[],
      profile: p.profile as Profile | null,
      people: people.people as MemoryData['people'],
      episodes: episodes.episodes as MemoryData['episodes'],
    };
  }, [query]);
  const act = async (p: Promise<unknown>) => {
    try {
      await p;
      loaded.reload();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const actions = memoryActions(request, loaded.reload);
  const data = loaded.data;

  function exportAll() {
    if (!data) return;
    const lines = data.memories.map((m) => `- ${m.text} (${m.kind}, ${shortDate(m.created)})`);
    const url = URL.createObjectURL(
      new Blob([`# What quail remembers\n\n${lines.join('\n')}\n`], { type: 'text/markdown' }),
    );
    const link = document.createElement('a');
    link.href = url;
    link.download = 'quail-memory.md';
    link.click();
    URL.revokeObjectURL(url);
  }

  return (
    <Page
      title="Memory"
      actions={
        <>
          <button
            type="button"
            disabled={undoPending}
            onClick={() =>
              void runUndo(() =>
                act(request('memory.undo', {}).then((r) => setNotice(String(r.notice || 'Nothing to undo.')))),
              )
            }
          >
            {undoPending ? 'Undoing…' : 'Undo last change'}
          </button>
          <button
            type="button"
            disabled={rebuildPending}
            onClick={() => void runRebuild(() => act(request('memory.profile', { rebuild: true })))}
          >
            {rebuildPending ? 'Rebuilding…' : 'Rebuild profile'}
          </button>
          <button type="button" className="quiet" onClick={exportAll} disabled={!data}>
            Export
          </button>
        </>
      }
    >
      {notice && <Markdown text={notice} />}
      <ErrorLine text={error} onDismiss={() => setError(undefined)} />
      <form
        className="inline-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (!adding.trim()) return;
          void runAdd(() => act(request('memory.add', { text: adding.trim() }).then(() => setAdding(''))));
        }}
      >
        <InlineField label="Add a fact">
          <input value={adding} onChange={(e) => setAdding(e.target.value)} placeholder="Prefers tea in the morning" />
        </InlineField>
        <button type="submit" className="primary" disabled={!adding.trim() || addPending}>
          {addPending ? 'Adding…' : 'Add'}
        </button>
      </form>
      <InlineField label="Search memory">
        <input className="search" type="search" value={query} onChange={(e) => onQuery(e.target.value)} />
      </InlineField>
      <LoadError what="memory" error={loaded.error} onRetry={loaded.reload} />
      {data ? (
        <MemoryView memories={data.memories} profile={data.profile} actions={actions} />
      ) : (
        !loaded.error && <Loading text="Loading memory…" />
      )}
      {data && data.people.length > 0 && (
        <section className="kind">
          <h2>People</h2>
          <ul className="plain-list">
            {data.people.map((p) => (
              <li key={p.id}>
                {p.name} <span className="muted">{p.memories === 1 ? '1 fact' : `${p.memories} facts`}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
      {data && data.episodes.length > 0 && (
        <section className="kind">
          <h2>Past conversations</h2>
          <ul className="plain-list">
            {data.episodes.map((e) => (
              <li key={e.sessionId}>
                <a href={`/c/${e.sessionId}`}>{e.title}</a> <span className="muted">{shortDate(e.at)}</span>
                <p className="muted">{e.summary}</p>
              </li>
            ))}
          </ul>
        </section>
      )}
    </Page>
  );
}
