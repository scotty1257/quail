import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { Heading } from '@astryxdesign/core/Heading';
import { List, ListItem } from '@astryxdesign/core/List';
import { Section } from '@astryxdesign/core/Section';
import { Switch } from '@astryxdesign/core/Switch';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { type ReactNode, type RefObject, useEffect, useRef, useState } from 'react';
import type {
  ExtensionPluginRow,
  ExtensionServerRow,
  ExtensionSkillRow,
  ExtensionsList,
  McpServerStatus,
} from '../../../src/engine/protocol/results';
import type { Connection } from '../connection';
import {
  type Editing,
  type ExtensionActions,
  extensionActions,
  isEditing,
  type RowContext,
  type ServerChange,
  type SwitchChange,
  skillKey,
} from '../extensionsactions';
import {
  CHANGES_APPLY_TEXT,
  EDIT_IN_APP_TEXT,
  type EnableTarget,
  emptyServerDraft,
  emptyText,
  filterExtensions,
  isOnIn,
  MCP_IN_APP_TEXT,
  NO_MATCH_TEXT,
  noteText,
  PLUGINS_OFF_TEXT,
  pluginCountsLine,
  pluginTarget,
  restartLine,
  serverChangeText,
  serverStatusLine,
  serverTarget,
  skillGroups,
  skillTarget,
} from '../extensionspage';
import { useFocusAfter, useFocusAfterRow } from '../focus';
import { Search } from '../icons';
import { ServerEditor, ServerForm, SkillEditor, SkillForm, SkillViewer } from './ExtensionForms';
import { NothingYet } from './Nest';
import {
  ErrorLine,
  LoadError,
  Loading,
  Page,
  type Request,
  ResultLine,
  RisingBanner,
  useBackOnline,
  useLoad,
  usePending,
} from './page';

/** The button that opened an editor, which takes the focus back as the editor closes. */
type Opener = RefObject<HTMLButtonElement | null>;

/** An editor under the row or heading whose button opened it, as a list item (`inList`) or a block of its own. */
function EditorUnder({
  opener,
  inList = false,
  children,
}: {
  opener: Opener;
  inList?: boolean;
  children: ReactNode;
}): ReactNode {
  const box = useRef<HTMLElement>(null);
  useFocusAfter(box, () => opener.current);
  const hold = (element: HTMLElement | null) => {
    box.current = element;
  };
  if (!inList) return <div ref={hold}>{children}</div>;
  return (
    <li ref={hold} className="fact-more">
      {children}
    </li>
  );
}

/** The ref for an extension's row: one that is removed while it holds the focus passes it to the nearest row. */
function useExtensionRow(): RefObject<HTMLLIElement | null> {
  const row = useRef<HTMLLIElement>(null);
  useFocusAfterRow(row);
  return row;
}

/** A row's Edit or View button, which opens its editor under it (and shuts any other). */
function OpenButton({
  opener,
  label,
  name,
  open,
  onOpen,
}: {
  opener: Opener;
  label: string;
  /** The accessible name, naming the item: "Edit the github server". */
  name: string;
  open: boolean;
  onOpen: () => void;
}): ReactNode {
  return <Button ref={opener} variant="ghost" label={label} aria-label={name} aria-expanded={open} onClick={onOpen} />;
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
          ctx.onNotSwitched({ target, enabled: next }, e.message);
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
  const row = useExtensionRow();
  const opener = useRef<HTMLButtonElement>(null);
  return (
    <>
      <ListItem
        ref={row}
        data-row="extension"
        label={<span className="row-title">{skill.name}</span>}
        description={
          <Text type="supporting">{rowLine(skill.description, skill.note !== undefined && noteText(skill.note))}</Text>
        }
        endContent={
          ctx.canEdit && (
            <span className="row-actions">
              <OpenButton
                opener={opener}
                label={skill.editable ? 'Edit' : 'View'}
                name={`${skill.editable ? 'Edit' : 'View'} the ${skill.name} skill`}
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
        <EditorUnder opener={opener} inList>
          {skill.editable ? (
            <SkillEditor skill={skill} actions={ctx.actions} onClose={close} />
          ) : (
            <SkillViewer skill={skill} actions={ctx.actions} onClose={close} />
          )}
        </EditorUnder>
      )}
    </>
  );
}

/** A section's Add button, which opens the form for a new item at the top of the section. */
function AddButton({
  opener,
  label,
  kind,
  ctx,
}: {
  opener: Opener;
  label: string;
  kind: 'skill' | 'server';
  ctx: RowContext;
}): ReactNode {
  const open = isEditing(ctx, kind, 'new');
  return (
    <Button
      ref={opener}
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
  found,
  onFound,
}: {
  skills: ExtensionSkillRow[];
  plugins: ExtensionPluginRow[];
  ctx: RowContext;
  searching: boolean;
  /** The new skill that turned out to be saved though the answer was lost, by name. */
  found?: string;
  onFound: (name: string) => void;
}): ReactNode {
  const adder = useRef<HTMLButtonElement>(null);
  return (
    <section className="page-section" aria-labelledby="extensions-skills">
      <div className="profile-head">
        <Heading level={2} id="extensions-skills">
          Skills
        </Heading>
        {ctx.canEdit && <AddButton opener={adder} label="Add a skill" kind="skill" ctx={ctx} />}
      </div>
      <ResultLine text={found && `The ${found} skill was saved.`} />
      {isEditing(ctx, 'skill', 'new') && (
        <EditorUnder opener={adder}>
          <SkillForm
            start={{ name: '', description: '', body: '' }}
            create
            actions={ctx.actions}
            onClose={() => ctx.setEditing(undefined)}
            onFound={onFound}
          />
        </EditorUnder>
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
  const row = useExtensionRow();
  const opener = useRef<HTMLButtonElement>(null);
  return (
    <>
      <ListItem
        ref={row}
        data-row="extension"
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
                  opener={opener}
                  label="Edit"
                  name={`Edit the ${server.name} server`}
                  open={open}
                  onOpen={() => ctx.setEditing(open ? undefined : { kind: 'server', key: server.name })}
                />
              )}
              {/* While its editor is open, the form owns the server's definition, so a switch here can't go stale under it. */}
              {!open && (
                <EnableSwitch
                  label={`Use the ${server.name} server`}
                  on={server.enabled}
                  target={serverTarget(server)}
                  ctx={ctx}
                />
              )}
            </span>
          )
        }
      />
      {open && (
        <EditorUnder opener={opener} inList>
          <ServerEditor
            name={server.name}
            actions={ctx.actions}
            onChanged={ctx.onServerChanged}
            onClose={() => ctx.setEditing(undefined)}
          />
        </EditorUnder>
      )}
    </>
  );
}

/** What Restart servers did: a line that says so, then the state of each server. `nth` counts the restarts. */
function RestartResult({ statuses, nth }: { statuses?: McpServerStatus[]; nth: number }): ReactNode {
  const isNoneRunning = statuses?.length === 0;
  return (
    <>
      <ResultLine
        text={statuses && (isNoneRunning ? 'Servers restarted. None is set to run.' : 'Servers restarted.')}
        nth={nth}
      />
      {statuses && !isNoneRunning && (
        <Section variant="muted">
          <ul className="history restart-list" aria-label="Servers after the restart">
            {statuses.map((s) => (
              <li key={s.name}>{restartLine(s)}</li>
            ))}
          </ul>
        </Section>
      )}
    </>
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
  restarts,
  change,
  onRestart,
}: {
  servers: ExtensionServerRow[];
  mcpAvailable: boolean;
  ctx: RowContext;
  searching: boolean;
  statuses?: McpServerStatus[];
  /** How often the servers were restarted from this page. */
  restarts: number;
  /** A config.toml server was saved or removed since the last restart, so the page offers one. */
  change?: ServerChange;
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
  const adder = useRef<HTMLButtonElement>(null);
  return (
    <section className="page-section" aria-labelledby="extensions-servers">
      <div className="profile-head">
        <Heading level={2} id="extensions-servers">
          MCP servers
        </Heading>
        {ctx.canEdit && (
          <span className="row-actions">
            <AddButton opener={adder} label="Add a server" kind="server" ctx={ctx} />
            {canRestart && restartButton}
          </span>
        )}
      </div>
      {!mcpAvailable && <Text type="supporting">{MCP_IN_APP_TEXT}</Text>}
      {change && <RisingBanner status="info" title={serverChangeText(change, canRestart)} collapsible={false} />}
      {isEditing(ctx, 'server', 'new') && (
        <EditorUnder opener={adder}>
          <ServerForm
            start={emptyServerDraft()}
            create
            actions={ctx.actions}
            onChanged={ctx.onServerChanged}
            onClose={() => ctx.setEditing(undefined)}
          />
        </EditorUnder>
      )}
      <RestartResult statuses={statuses} nth={restarts} />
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
  // Why a switch or a restart failed. It goes once that was done after all.
  const [error, setError] = useState<{ text: string; of: 'switch' | 'restart' }>();
  const settled = (what: 'switch' | 'restart') => setError((e) => (e?.of === what ? undefined : e));
  const [statuses, setStatuses] = useState(startStatuses);
  const [restarts, setRestarts] = useState(0);
  const [editing, setEditing] = useState<Editing>(startEditing);
  const [serverChange, setServerChange] = useState<ServerChange>();
  const search = useRef<HTMLInputElement>(null);
  const [foundSkill, setFoundSkill] = useState<string>();
  // The changes of switches that failed and are not made yet. One is made after all when only its answer was lost, or
  // once the switch is pressed again and it works.
  const [notSwitched, setNotSwitched] = useState<SwitchChange[]>([]);
  const [wasSwitched, setWasSwitched] = useState(false);
  const [reading, setReading] = useState(list);
  if (list !== reading) {
    setReading(list);
    const left = notSwitched.filter((c) => isOnIn(list, c.target) !== c.enabled);
    if (left.length < notSwitched.length) {
      setWasSwitched(true);
      if (left.length === 0) settled('switch');
      setNotSwitched(left);
    }
  }
  const ctx: RowContext = {
    canEdit: list.canEdit,
    actions,
    onNotSwitched: (change, message) => {
      setNotSwitched((before) => [...before, change]);
      setError({ text: message, of: 'switch' });
    },
    editing,
    setEditing: (next) => {
      setEditing(next);
      if (next) setFoundSkill(undefined);
    },
    onServerChanged: setServerChange,
  };
  const shown = filterExtensions(list, query);
  const searching = query.trim() !== '';
  const restart = () =>
    actions.restart().then(
      (s) => {
        setStatuses(s);
        setRestarts((n) => n + 1);
        setServerChange(undefined);
        settled('restart');
      },
      (e: Error) => setError({ text: e.message, of: 'restart' }),
    );
  return (
    <>
      <TextInput
        ref={search}
        label="Search extensions"
        isLabelHidden
        placeholder="Search skills, servers and plugins"
        type="search"
        startIcon={Search}
        value={query}
        onChange={setQuery}
      />
      {!list.canEdit && <Text type="supporting">{EDIT_IN_APP_TEXT}</Text>}
      {(changed || wasSwitched) && <RisingBanner status="info" title={CHANGES_APPLY_TEXT} collapsible={false} />}
      {list.broken && <RisingBanner status="warning" title={list.broken} collapsible={false} />}
      <ErrorLine
        text={error?.text}
        onDismiss={() => {
          setError(undefined);
          setNotSwitched([]);
        }}
        next={() => search.current}
      />
      <SkillsSection
        skills={shown.skills}
        plugins={list.plugins}
        ctx={ctx}
        searching={searching}
        found={foundSkill}
        onFound={setFoundSkill}
      />
      <ServersSection
        servers={shown.servers}
        mcpAvailable={list.mcpAvailable}
        ctx={ctx}
        searching={searching}
        statuses={statuses}
        restarts={restarts}
        change={serverChange}
        onRestart={restart}
      />
      <PluginsSection plugins={shown.plugins} skipped={list.skippedPlugins} ctx={ctx} searching={searching} />
    </>
  );
}

/**
 * The Extensions page (a sidebar page): every skill, MCP server and Claude Code plugin quail can load, each with
 * an on/off switch in the desktop app; a browser sees them read-only. Outside a conversation there is no project, so
 * project skills are not listed here.
 */
export function ExtensionsPage({
  request,
  connection,
}: {
  request: Request;
  /** Says when the connection is back, for the list to be read again. */
  connection?: Pick<Connection, 'onState'>;
}): ReactNode {
  const list = useLoad(() => request('extensions.list', {}), []);
  // An answer lost with the connection may have been to a change that was made.
  useBackOnline(connection, list.reload);
  const [changed, setChanged] = useState(false);
  const actions = extensionActions(request, () => {
    setChanged(true);
    list.reload();
  });
  return (
    <Page title="Extensions" page="extensions">
      <LoadError what="extensions" error={list.error} onRetry={list.reload} />
      {!list.data && !list.error && <Loading text="Loading extensions…" />}
      {list.data && <ExtensionsView list={list.data} actions={actions} changed={changed} />}
    </Page>
  );
}
