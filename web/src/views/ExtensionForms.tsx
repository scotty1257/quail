import { Button } from '@astryxdesign/core/Button';
import { CheckboxInput } from '@astryxdesign/core/CheckboxInput';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Text } from '@astryxdesign/core/Text';
import { TextArea } from '@astryxdesign/core/TextArea';
import { TextInput } from '@astryxdesign/core/TextInput';
import { type ReactNode, useState } from 'react';
import type { ExtensionSkillRow, McpServerDefinition } from '../../../src/engine/protocol/results';
import {
  type ServerDraft,
  type ServerSaveParams,
  type SkillDraft,
  secretWarnings,
  serverDraftFrom,
  serverSaveParams,
  skillDraftProblem,
  skillSaveParams,
} from '../extensionspage';
import { ErrorLine, LoadError, Loading, saveAndClose, useLoad, usePending } from './page';

/*
 * The Extensions page's editors: a skill's form, a read-only view of a skill quail can't change, and an MCP server's
 * form. Each saves once however often its button is pressed (usePending), stays open with what was typed when the
 * engine refuses, and shows the engine's sentence.
 */

/** A skill's text as extensions.get returns it. */
export interface SkillText {
  description: string;
  body: string;
  file: string;
  editable: boolean;
}

/** What the editors ask the engine; each rejects with the engine's sentence. */
export interface EditorActions {
  getSkill: (skill: Pick<ExtensionSkillRow, 'origin' | 'name'>) => Promise<SkillText>;
  saveSkill: (params: ReturnType<typeof skillSaveParams>) => Promise<void>;
  deleteSkill: (name: string) => Promise<void>;
  getServer: (name: string) => Promise<McpServerDefinition>;
  saveServer: (params: ServerSaveParams) => Promise<void>;
  removeServer: (name: string) => Promise<void>;
}

/**
 * An inline "are you sure" for a destructive button: the question, a way back, and the button that does it, which
 * says so while it runs.
 */
function Confirm({
  question,
  action,
  doing,
  busy,
  onConfirm,
  onKeep,
}: {
  question: string;
  action: string;
  doing: string;
  busy: boolean;
  onConfirm: () => void;
  onKeep: () => void;
}): ReactNode {
  return (
    <span className="row-actions">
      <Text type="supporting">{question}</Text>
      <Button variant="ghost" label="Keep it" onClick={onKeep} />
      <Button variant="destructive" label={busy ? doing : action} isDisabled={busy} onClick={onConfirm} />
    </span>
  );
}

/**
 * The skill form: a name (only for a new skill: a skill's name is its folder), the one-line description the model
 * reads to decide when to use it, and the instructions. An existing skill can also be moved to the trash, after
 * asking.
 */
export function SkillForm({
  start,
  create,
  actions,
  onClose,
}: {
  start: SkillDraft;
  create: boolean;
  actions: EditorActions;
  onClose: () => void;
}): ReactNode {
  const [draft, setDraft] = useState(start);
  const [error, setError] = useState<string>();
  const [confirming, setConfirming] = useState(false);
  const [saving, runSave] = usePending();
  const [deleting, runDelete] = usePending();
  const set = (part: Partial<SkillDraft>) => setDraft((d) => ({ ...d, ...part }));
  const save = () => {
    const problem = skillDraftProblem(draft);
    if (problem) return setError(problem);
    setError(undefined);
    saveAndClose(runSave, () => actions.saveSkill(skillSaveParams(draft, create)), onClose).catch((e: Error) =>
      setError(e.message),
    );
  };
  const trash = () =>
    void runDelete(async () => {
      await actions.deleteSkill(draft.name);
      return true;
    }).then(
      (done) => done && onClose(),
      (e: Error) => setError(e.message),
    );
  return (
    <form
      className="field-block"
      aria-label={create ? 'New skill' : `Edit the ${start.name} skill`}
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      {create && (
        <TextInput
          label="Name"
          description="Lowercase letters, digits and hyphens. It is the skill's folder in ~/.config/quail/skills."
          value={draft.name}
          onChange={(name) => set({ name })}
          hasAutoFocus
        />
      )}
      <TextInput
        label="Description"
        description="One line that tells the model when to use the skill."
        value={draft.description}
        onChange={(description) => set({ description })}
      />
      <TextArea label="Instructions" rows={12} value={draft.body} onChange={(body) => set({ body })} />
      <ErrorLine text={error} onDismiss={() => setError(undefined)} />
      {confirming ? (
        <Confirm
          question="Move this skill to the trash?"
          action="Move to trash"
          doing="Moving…"
          busy={deleting}
          onConfirm={trash}
          onKeep={() => setConfirming(false)}
        />
      ) : (
        <span className="row-actions">
          <Button variant="ghost" label="Cancel" onClick={onClose} />
          {!create && <Button variant="destructive" label="Delete" onClick={() => setConfirming(true)} />}
          <Button type="submit" variant="primary" label={saving ? 'Saving…' : 'Save'} isDisabled={saving} />
        </span>
      )}
    </form>
  );
}

/** An existing skill's form, once its text has loaded from the engine. */
export function SkillEditor({
  skill,
  actions,
  onClose,
}: {
  skill: ExtensionSkillRow;
  actions: EditorActions;
  onClose: () => void;
}): ReactNode {
  const text = useLoad(() => actions.getSkill(skill), [skill.origin, skill.name]);
  if (text.error) return <LoadError what="the skill" error={text.error} onRetry={text.reload} />;
  if (!text.data) return <Loading text="Loading the skill…" />;
  const start = { name: skill.name, description: text.data.description, body: text.data.body };
  return <SkillForm start={start} create={false} actions={actions} onClose={onClose} />;
}

/** A skill quail can't change (another folder's, a plugin's, a project's): where it is and what it says. */
export function SkillViewer({
  skill,
  actions,
  onClose,
}: {
  skill: ExtensionSkillRow;
  actions: EditorActions;
  onClose: () => void;
}): ReactNode {
  const text = useLoad(() => actions.getSkill(skill), [skill.origin, skill.name]);
  return (
    <div className="field-block">
      <LoadError what="the skill" error={text.error} onRetry={text.reload} />
      {!text.data && !text.error && <Loading text="Loading the skill…" />}
      {text.data && (
        <>
          <Text type="supporting">
            {text.data.file}. Quail only edits skills in ~/.config/quail/skills; change this one where it lives.
          </Text>
          <pre className="approval-preview">{text.data.body}</pre>
        </>
      )}
      <Button variant="ghost" label="Close" onClick={onClose} />
    </div>
  );
}

/** The warnings under an env or headers box: one per value that looks like a secret written out. */
function SecretWarnings({ text }: { text: string }): ReactNode {
  const warnings = secretWarnings(text);
  if (!warnings.length) return null;
  return (
    <div role="status">
      {warnings.map((w) => (
        <Text key={w} type="supporting">
          {w}
        </Text>
      ))}
    </div>
  );
}

/** The fields of a server that runs as a program on this Mac. */
function ProgramFields({ draft, set }: { draft: ServerDraft; set: (part: Partial<ServerDraft>) => void }): ReactNode {
  return (
    <>
      <TextInput
        label="Command"
        description="The program that starts the server, such as npx or uvx."
        value={draft.command}
        onChange={(command) => set({ command })}
      />
      <TextArea
        label="Arguments"
        description="One per line."
        rows={3}
        value={draft.args}
        onChange={(args) => set({ args })}
      />
      <TextArea
        label="Environment"
        description="One NAME=value per line. Write $NAME to pass a value from quail's own environment."
        rows={3}
        value={draft.env}
        onChange={(env) => set({ env })}
      />
      <SecretWarnings text={draft.env} />
      <CheckboxInput
        label="Pass quail's whole environment"
        description="The server gets every key and token in quail's environment, not just the ones above. Leave this off unless the server needs it."
        value={draft.inheritEnv}
        onChange={(inheritEnv) => set({ inheritEnv })}
      />
      <TextInput
        label="Working folder (optional)"
        value={draft.cwd}
        onChange={(cwd) => set({ cwd })}
        placeholder="~/mcp/server"
      />
    </>
  );
}

/** The fields of a server reached over HTTP. */
function AddressFields({ draft, set }: { draft: ServerDraft; set: (part: Partial<ServerDraft>) => void }): ReactNode {
  return (
    <>
      <TextInput
        label="URL"
        value={draft.url}
        onChange={(url) => set({ url })}
        placeholder="https://mcp.example.com/mcp"
      />
      <TextArea
        label="Headers"
        description="One Name=value per line. Write $NAME to pass a value from quail's own environment."
        rows={3}
        value={draft.headers}
        onChange={(headers) => set({ headers })}
      />
      <SecretWarnings text={draft.headers} />
    </>
  );
}

/**
 * The MCP server form: a name (only for a new server), how quail reaches it (a program it runs, or a url), that
 * way's fields, and whether it is on, trusted and how long it may take to start. A config.toml server can also be
 * removed, after asking. A save writes config.toml; servers pick it up on Restart servers.
 */
export function ServerForm({
  start,
  create,
  actions,
  onSaved,
  onClose,
}: {
  start: ServerDraft;
  create: boolean;
  actions: EditorActions;
  /** The save worked: the page offers Restart servers. */
  onSaved: () => void;
  onClose: () => void;
}): ReactNode {
  const [draft, setDraft] = useState(start);
  const [error, setError] = useState<string>();
  const [confirming, setConfirming] = useState(false);
  const [saving, runSave] = usePending();
  const [removing, runRemove] = usePending();
  const set = (part: Partial<ServerDraft>) => setDraft((d) => ({ ...d, ...part }));
  const save = () => {
    const params = serverSaveParams(draft, create);
    if ('problem' in params) return setError(params.problem);
    setError(undefined);
    const close = () => {
      onSaved();
      onClose();
    };
    saveAndClose(runSave, () => actions.saveServer(params), close).catch((e: Error) => setError(e.message));
  };
  const remove = () =>
    void runRemove(async () => {
      await actions.removeServer(start.name);
      return true;
    }).then(
      (done) => done && onClose(),
      (e: Error) => setError(e.message),
    );
  return (
    <form
      className="field-block"
      aria-label={create ? 'New MCP server' : `Edit the ${start.name} server`}
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      {create && (
        <TextInput
          label="Name"
          description="Up to 32 letters, digits, - or _. Its tools are named after it."
          value={draft.name}
          onChange={(name) => set({ name })}
          hasAutoFocus
        />
      )}
      <SegmentedControl
        label="How quail reaches the server"
        value={draft.transport}
        onChange={(v) => set({ transport: v === 'http' ? 'http' : 'stdio' })}
      >
        <SegmentedControlItem value="stdio" label="Runs a program" />
        <SegmentedControlItem value="http" label="Reaches a URL" />
      </SegmentedControl>
      {draft.transport === 'stdio' ? (
        <ProgramFields draft={draft} set={set} />
      ) : (
        <AddressFields draft={draft} set={set} />
      )}
      <CheckboxInput
        label="Run its tools without asking"
        description="Quail won't ask before each call to this server's tools. Turn it on only for a server you trust."
        value={draft.trust}
        onChange={(trust) => set({ trust })}
      />
      <TextInput
        label="Startup timeout in seconds (optional)"
        inputMode="numeric"
        value={draft.startupTimeout}
        onChange={(startupTimeout) => set({ startupTimeout })}
        placeholder="30"
      />
      <CheckboxInput label="Use this server" value={draft.enabled} onChange={(enabled) => set({ enabled })} />
      <ErrorLine text={error} onDismiss={() => setError(undefined)} />
      {confirming ? (
        <Confirm
          question="Remove this server from config.toml?"
          action="Remove"
          doing="Removing…"
          busy={removing}
          onConfirm={remove}
          onKeep={() => setConfirming(false)}
        />
      ) : (
        <span className="row-actions">
          <Button variant="ghost" label="Cancel" onClick={onClose} />
          {!create && <Button variant="destructive" label="Remove" onClick={() => setConfirming(true)} />}
          <Button type="submit" variant="primary" label={saving ? 'Saving…' : 'Save'} isDisabled={saving} />
        </span>
      )}
    </form>
  );
}

/** A config.toml server's form, once its definition has loaded from the engine. */
export function ServerEditor({
  name,
  actions,
  onSaved,
  onClose,
}: {
  name: string;
  actions: EditorActions;
  onSaved: () => void;
  onClose: () => void;
}): ReactNode {
  const def = useLoad(() => actions.getServer(name), [name]);
  if (def.error) return <LoadError what="the server" error={def.error} onRetry={def.reload} />;
  if (!def.data) return <Loading text="Loading the server…" />;
  return (
    <ServerForm
      start={serverDraftFrom(name, def.data)}
      create={false}
      actions={actions}
      onSaved={onSaved}
      onClose={onClose}
    />
  );
}
