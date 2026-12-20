import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { Heading } from '@astryxdesign/core/Heading';
import { List, ListItem } from '@astryxdesign/core/List';
import { Section } from '@astryxdesign/core/Section';
import { Switch } from '@astryxdesign/core/Switch';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { type ReactNode, useEffect, useState } from 'react';
import type {
  ExtensionPluginRow,
  ExtensionServerRow,
  ExtensionSkillRow,
  ExtensionsList,
  McpServerStatus,
} from '../../../src/engine/protocol/results';
import {
  CHANGES_APPLY_TEXT,
  EDIT_IN_APP_TEXT,
  type EnableTarget,
  emptyServerDraft,
  emptyText,
  filterExtensions,
  MCP_IN_APP_TEXT,
  NO_MATCH_TEXT,
  noteText,
  PLUGINS_OFF_TEXT,
  pluginCountsLine,
  pluginTarget,
  restartLine,
  serverStatusLine,
  serverTarget,
  skillGroups,
  skillTarget,
} from '../extensionspage';
import { Search } from '../icons';
import { type EditorActions, ServerEditor, ServerForm, SkillEditor, SkillForm, SkillViewer } from './ExtensionForms';
import { NothingYet } from './Nest';
import { ErrorLine, LoadError, Loading, Page, type Request, RisingBanner, useLoad, usePending } from './page';

/**
 * What the Extensions page asks the engine to do. Each one rejects with the engine's sentence when it is refused, so
 * the page can show it; a change also tells the page to reload and to say that it applies to the next conversation.
 */
export interface ExtensionActions extends EditorActions {
  enable: (target: EnableTarget, enabled: boolean) => Promise<void>;
  /** Restart servers: the statuses the engine returns for every server it runs now. */
  restart: () => Promise<McpServerStatus[]>;
}

/** The page's actions over `request`; after each change, `changed` runs (the banner and a reload). */
export function extensionActions(request: Request, changed: () => void): ExtensionActions {
  return {
    enable: (target, enabled) => request('extensions.enable', { ...target, enabled }).then(changed),
    restart: async () => {
      const { servers } = await request('extensions.restart', {});
      changed();
      return servers;
    },
    getSkill: async ({ origin, name }) => {
      const detail = await request('extensions.get', { kind: 'skill', origin, name });
      if (detail.kind !== 'skill') throw new Error('The engine sent something other than a skill. Reload the page.');
      return detail;
    },
    saveSkill: (params) => request('extensions.skill.save', params).then(changed),
    deleteSkill: (name) => request('extensions.skill.delete', { name }).then(changed),
    getServer: async (name) => {
      const detail = await request('extensions.get', { kind: 'server', name });
      if (detail.kind !== 'server') throw new Error('The engine sent something other than a server. Reload the page.');
      return detail.server;
    },
    saveServer: (params) => request('extensions.mcp.save', params).then(changed),
    removeServer: (name) => request('extensions.mcp.remove', { name }).then(changed),
  };
}

/** Which editor is open: a new skill or server, or the one for a row (by its key). One at a time. */
export type Editing = { kind: 'skill' | 'server'; key: string } | undefined;

/** A skill row's key: origin, name and file, since a shadowed skill shares its name with the one that won. */
const skillKey = (s: ExtensionSkillRow) => `${s.origin}/${s.name}/${s.file}`;

/** What the rows need from the page: whether they may change anything, and how to say a change failed. */
interface RowContext {
  canEdit: boolean;
  actions: ExtensionActions;
  onError: (message: string) => void;
  editing: Editing;
  setEditing: (editing: Editing) => void;
  /** A server was saved: the page offers Restart servers. */
  onServerSaved: () => void;
}

/** Whether `kind`'s editor for `key` is the open one. */
const isEditing = (ctx: RowContext, kind: 'skill' | 'server', key: string) =>
  ctx.editing?.kind === kind && ctx.editing.key === key;

/** A row's Edit or View button, which opens its editor under it (and shuts any other). */
function OpenButton({ label, open, onOpen }: { label: string; open: boolean; onOpen: () => void }): ReactNode {
  return <Button variant="ghost" label={label} aria-expanded={open} onClick={onOpen} />;
}

/**
 * A row's on/off switch, named for the item ("Use the pdf skill") so a screen reader says what it turns off. It shows
 * the new state at once and keeps it while extensions.enable runs; a refusal puts it back and shows the reason. The
 * row's own `on` wins again once the reloaded list arrives.
 */
function EnableSwitch({
  label,
  on,
  target,
  ctx,
}: {
  label: string;
  on: boolean;
  target: EnableTarget;
  ctx: RowContext;
}): ReactNode {
  const [shown, setShown] = useState<boolean>();
  const [pending, run] = usePending();
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new `on` from the reload is what clears the shown state.
  useEffect(() => setShown(undefined), [on]);
  return (
    <Switch
      label={label}
      isLabelHidden
      size="sm"
      value={shown ?? on}
      isDisabled={pending}
      onChange={(next) => {
        setShown(next);
        void run(() => ctx.actions.enable(target, next)).catch((e: Error) => {
          setShown(undefined);
          ctx.onError(e.message);
        });
      }}
    />
  );
}

/** A row's supporting line: the parts that have something to say, joined with a dot. */
function rowLine(...parts: (string | undefined | false)[]): string {
  return parts.filter(Boolean).join(' · ');
}

/** One skill: its name, what it is for, any note (shadowed, skipped, waiting for /trust), and its switch. */
function SkillItem({ skill, ctx }: { skill: ExtensionSkillRow; ctx: RowContext }): ReactNode {
  const key = skillKey(skill);
  const open = isEditing(ctx, 'skill', key);
  const close = () => ctx.setEditing(undefined);
  return (
    <>
      <ListItem
        label={<span className="row-title">{skill.name}</span>}
        description={
          <Text type="supporting">{rowLine(skill.description, skill.note !== undefined && noteText(skill.note))}</Text>
        }
        endContent={
          ctx.canEdit && (
            <span className="row-actions">
              <OpenButton
                label={skill.editable ? 'Edit' : 'View'}
                open={open}
                onOpen={() => ctx.setEditing(open ? undefined : { kind: 'skill', key })}
              />
              <EnableSwitch
                label={`Use the ${skill.name} skill`}
                on={skill.enabled}
                target={skillTarget(skill)}
                ctx={ctx}
              />
            </span>
          )
        }
      />
      {open && (
        <li className="fact-more">
          {skill.editable ? (
            <SkillEditor skill={skill} actions={ctx.actions} onClose={close} />
          ) : (
            <SkillViewer skill={skill} actions={ctx.actions} onClose={close} />
          )}
        </li>
      )}
    </>
  );
}

/** A section's Add button, which opens the form for a new item at the top of the section. */
function AddButton({ label, kind, ctx }: { label: string; kind: 'skill' | 'server'; ctx: RowContext }): ReactNode {
  const open = isEditing(ctx, kind, 'new');
  return (
    <Button
      variant="ghost"
      size="sm"
      label={label}
      aria-expanded={open}
      onClick={() => ctx.setEditing(open ? undefined : { kind, key: 'new' })}
    />
  );
}

/** The Skills section: the skills grouped by the folder or plugin they come from. */
function SkillsSection({
  skills,
  plugins,
  ctx,
  searching,
}: {
  skills: ExtensionSkillRow[];
  plugins: ExtensionPluginRow[];
  ctx: RowContext;
  searching: boolean;
}): ReactNode {
  return (
    <section className="page-section" aria-labelledby="extensions-skills">
      <div className="profile-head">
        <Heading level={2} id="extensions-skills">
          Skills
        </Heading>
        {ctx.canEdit && <AddButton label="Add a skill" kind="skill" ctx={ctx} />}
      </div>
      {isEditing(ctx, 'skill', 'new') && (
        <SkillForm
          start={{ name: '', description: '', body: '' }}
          create
          actions={ctx.actions}
          onClose={() => ctx.setEditing(undefined)}
        />
      )}
      {skills.length === 0 && <NothingYet text={searching ? NO_MATCH_TEXT : emptyText('skills', ctx.canEdit)} />}
      {skillGroups(skills, plugins).map((group) => (
        <div key={group.origin}>
          <Heading level={3}>{group.label}</Heading>
          <List hasDividers>
            {group.skills.map((s) => (
              <SkillItem key={skillKey(s)} skill={s} ctx={ctx} />
            ))}
          </List>
        </div>
      ))}
    </section>
  );
}

/** One MCP server: its name, what it runs or reaches, how it is running, any note, and its switch. */
function ServerItem({ server, ctx }: { server: ExtensionServerRow; ctx: RowContext }): ReactNode {
  const from = server.origin === 'config' ? undefined : `from ${server.origin.replace(/^plugin:/, 'plugin ')}`;
  const open = isEditing(ctx, 'server', server.name);
  return (
    <>
      <ListItem
        label={
          <span className="row-title">
            {server.name} {server.trust && <Badge variant="warning" label="Runs tools without asking" />}
          </span>
        }
        description={
          <Text type="supporting">
            {rowLine(
              server.summary,
              from,
              serverStatusLine(server),
              server.note !== undefined && noteText(server.note),
            )}
          </Text>
        }
        endContent={
          ctx.canEdit && (
            <span className="row-actions">
              {server.editable && (
                <OpenButton
                  label="Edit"
                  open={open}
                  onOpen={() => ctx.setEditing(open ? undefined : { kind: 'server', key: server.name })}
                />
              )}
              <EnableSwitch
                label={`Use the ${server.name} server`}
                on={server.enabled}
                target={serverTarget(server)}
                ctx={ctx}
              />
            </span>
          )
        }
      />
      {open && (
        <li className="fact-more">
          <ServerEditor
            name={server.name}
            actions={ctx.actions}
            onSaved={ctx.onServerSaved}
            onClose={() => ctx.setEditing(undefined)}
          />
        </li>
      )}
    </>
  );
}

/** The servers' state after Restart servers, one line each. */
function RestartResult({ statuses }: { statuses: McpServerStatus[] }): ReactNode {
  return (
    <Section variant="muted">
      <Text type="supporting" role="status">
        {statuses.length ? 'Servers restarted.' : 'Servers restarted. None is set to run.'}
      </Text>
      {statuses.length > 0 && (
        <ul className="history" aria-label="Servers after the restart">
          {statuses.map((s) => (
            <li key={s.name}>{restartLine(s)}</li>
          ))}
        </ul>
      )}
    </Section>
  );
}

/**
 * The MCP servers section. Restart servers shows only where it means something: on an engine that runs servers, for
 * the client that may change them.
 */
function ServersSection({
  servers,
  mcpAvailable,
  ctx,
  searching,
  statuses,
  saved,
  onRestart,
}: {
  servers: ExtensionServerRow[];
  mcpAvailable: boolean;
  ctx: RowContext;
  searching: boolean;
  statuses?: McpServerStatus[];
  /** A server was saved since the last restart, so the page offers one. */
  saved: boolean;
  onRestart: () => Promise<void>;
}): ReactNode {
  const [restarting, run] = usePending();
  const restartButton = (
    <Button
      variant="ghost"
      size="sm"
      label={restarting ? 'Restarting…' : 'Restart servers'}
      isDisabled={restarting}
      onClick={() => void run(onRestart)}
    />
  );
  const canRestart = mcpAvailable && ctx.canEdit;
  return (
    <section className="page-section" aria-labelledby="extensions-servers">
      <div className="profile-head">
        <Heading level={2} id="extensions-servers">
          MCP servers
        </Heading>
        {ctx.canEdit && (
          <span className="row-actions">
            <AddButton label="Add a server" kind="server" ctx={ctx} />
            {canRestart && restartButton}
          </span>
        )}
      </div>
      {!mcpAvailable && <Text type="supporting">{MCP_IN_APP_TEXT}</Text>}
      {saved && (
        <RisingBanner
          status="info"
          title={
            canRestart
              ? 'Saved to config.toml. Restart servers to start it with these settings.'
              : 'Saved to config.toml.'
          }
          collapsible={false}
        />
      )}
      {isEditing(ctx, 'server', 'new') && (
        <ServerForm
          start={emptyServerDraft()}
          create
          actions={ctx.actions}
          onSaved={ctx.onServerSaved}
          onClose={() => ctx.setEditing(undefined)}
        />
      )}
      {statuses && <RestartResult statuses={statuses} />}
      {servers.length === 0 && <NothingYet text={searching ? NO_MATCH_TEXT : emptyText('servers', ctx.canEdit)} />}
      <List hasDividers>
        {servers.map((s) => (
          <ServerItem key={s.name} server={s} ctx={ctx} />
        ))}
      </List>
    </section>
  );
}

/** One plugin: its name, what it is, what it brings, and its switch; its problems are listed under it. */
function PluginItem({ plugin, ctx }: { plugin: ExtensionPluginRow; ctx: RowContext }): ReactNode {
  const by = plugin.author ? `by ${plugin.author}` : undefined;
  return (
    <>
      <ListItem
        label={<span className="row-title">{plugin.name}</span>}
        description={
          <Text type="supporting">
            {rowLine(plugin.description, pluginCountsLine(plugin.counts), plugin.version && `v${plugin.version}`, by)}
          </Text>
        }
        endContent={
          ctx.canEdit && (
            <span className="row-actions">
              <EnableSwitch
                label={`Use the ${plugin.name} plugin`}
                on={plugin.enabled}
                target={pluginTarget(plugin)}
                ctx={ctx}
              />
            </span>
          )
        }
      />
      {plugin.problems.length > 0 && (
        <li className="fact-more">
          <ul className="history" aria-label={`Problems with ${plugin.name}`}>
            {plugin.problems.map((p) => (
              <li key={p}>{noteText(p)}</li>
            ))}
          </ul>
        </li>
      )}
    </>
  );
}

/** The Plugins section: why plugins start off, the installed ones, and the ones quail could not read. */
function PluginsSection({
  plugins,
  skipped,
  ctx,
  searching,
}: {
  plugins: ExtensionPluginRow[];
  skipped: ExtensionsList['skippedPlugins'];
  ctx: RowContext;
  searching: boolean;
}): ReactNode {
  return (
    <section className="page-section" aria-labelledby="extensions-plugins">
      <Heading level={2} id="extensions-plugins">
        Plugins
      </Heading>
      <Text type="supporting">{PLUGINS_OFF_TEXT}</Text>
      {plugins.length === 0 && skipped.length === 0 && (
        <NothingYet text={searching ? NO_MATCH_TEXT : emptyText('plugins', ctx.canEdit)} />
      )}
      <List hasDividers>
        {plugins.map((p) => (
          <PluginItem key={p.id} plugin={p} ctx={ctx} />
        ))}
      </List>
      {skipped.length > 0 && (
        <Section variant="muted">
          <Text type="supporting">Quail skipped these plugins:</Text>
          <ul className="history" aria-label="Skipped plugins">
            {skipped.map((s) => (
              <li key={s.id}>
                {s.id}: {s.reason}
              </li>
            ))}
          </ul>
        </Section>
      )}
    </section>
  );
}

/**
 * The Extensions page once the list is loaded: a search box, the read-only line or the banner that says changes wait
 * for the next conversation, then Skills, MCP servers and Plugins. With `canEdit` false (a browser) it has no switch
 * and no button. Pure apart from its own state: the page passes the list and the actions in.
 */
export function ExtensionsView({
  list,
  actions,
  changed = false,
  startStatuses,
  startEditing,
}: {
  list: ExtensionsList;
  actions: ExtensionActions;
  /** Something was changed on this page, so the banner shows. */
  changed?: boolean;
  /** The statuses of a restart already done; a static render can start with some. */
  startStatuses?: McpServerStatus[];
  /** The editor open at first; a static render can start with one open to check its markup. */
  startEditing?: Editing;
}): ReactNode {
  const [query, setQuery] = useState('');
  const [error, setError] = useState<string>();
  const [statuses, setStatuses] = useState(startStatuses);
  const [editing, setEditing] = useState<Editing>(startEditing);
  const [serverSaved, setServerSaved] = useState(false);
  const ctx: RowContext = {
    canEdit: list.canEdit,
    actions,
    onError: setError,
    editing,
    setEditing,
    onServerSaved: () => setServerSaved(true),
  };
  const shown = filterExtensions(list, query);
  const searching = query.trim() !== '';
  const restart = () =>
    actions.restart().then(
      (s) => {
        setStatuses(s);
        setServerSaved(false);
      },
      (e: Error) => setError(e.message),
    );
  return (
    <>
      <TextInput
        label="Search extensions"
        isLabelHidden
        placeholder="Search skills, servers and plugins"
        type="search"
        startIcon={Search}
        value={query}
        onChange={setQuery}
      />
      {!list.canEdit && <Text type="supporting">{EDIT_IN_APP_TEXT}</Text>}
      {changed && <RisingBanner status="info" title={CHANGES_APPLY_TEXT} collapsible={false} />}
      {list.broken && <RisingBanner status="warning" title={list.broken} collapsible={false} />}
      <ErrorLine text={error} onDismiss={() => setError(undefined)} />
      <SkillsSection skills={shown.skills} plugins={list.plugins} ctx={ctx} searching={searching} />
      <ServersSection
        servers={shown.servers}
        mcpAvailable={list.mcpAvailable}
        ctx={ctx}
        searching={searching}
        statuses={statuses}
        saved={serverSaved}
        onRestart={restart}
      />
      <PluginsSection plugins={shown.plugins} skipped={list.skippedPlugins} ctx={ctx} searching={searching} />
    </>
  );
}

/**
 * The Extensions page (gear ▸ Extensions): every skill, MCP server and Claude Code plugin quail can load, each with
 * an on/off switch in the desktop app; a browser sees them read-only. Outside a conversation there is no project, so
 * project skills are not listed here.
 */
export function ExtensionsPage({ request }: { request: Request }): ReactNode {
  const list = useLoad(() => request('extensions.list', {}), []);
  const [changed, setChanged] = useState(false);
  const actions = extensionActions(request, () => {
    setChanged(true);
    list.reload();
  });
  return (
    <Page title="Extensions">
      <LoadError what="extensions" error={list.error} onRetry={list.reload} />
      {!list.data && !list.error && <Loading text="Loading extensions…" />}
      {list.data && <ExtensionsView list={list.data} actions={actions} changed={changed} />}
    </Page>
  );
}
