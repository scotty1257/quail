import { Button } from '@astryxdesign/core/Button';
import { CheckboxInput } from '@astryxdesign/core/CheckboxInput';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Text } from '@astryxdesign/core/Text';
import { TextArea } from '@astryxdesign/core/TextArea';
import { TextInput } from '@astryxdesign/core/TextInput';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import type { ExtensionSkillRow } from '../../../src/engine/protocol/results';
import { connectionDropped, untilAnswered } from '../connection';
import type { EditorActions, ServerChange } from '../extensionsactions';
import {
  holdsServer,
  holdsSkill,
  type ServerDraft,
  type SkillDraft,
  secretWarnings,
  serverDraftFrom,
  serverSaveParams,
  serverTakenText,
  skillDraftProblem,
  skillSaveParams,
  skillTakenText,
} from '../extensionspage';
import { firstField } from '../focus';
import { Confirm, useConfirmedDelete } from './Confirm';
import {
  ErrorLine,
  LoadError,
  Loading,
  ResultLine,
  saveAndClose,
  TYPED_SINCE_TEXT,
  useLoad,
  usePending,
  useTypedSince,
} from './page';

/*
 * The Extensions page's editors: a skill's form, a read-only view of a skill quail can't change, and an MCP server's
 * form. Each saves once however often its button is pressed (usePending), stays open with what was typed when the
 * engine refuses, and shows the engine's sentence.
 */

/** What a form needs to find out whether a new item was made when the answer to its save was lost. */
interface LostSave<Draft, Item> {
  /** The item the engine holds under that name; rejects when there is none. */
  find: (name: string) => Promise<Item>;
  /** Whether that item holds what the save sent. */
  holds: (found: Item, sent: Draft) => boolean;
  /** What the form says when it holds something else. */
  takenText: (name: string) => string;
  /** The item was made: the page is told what it hears after any other save. */
  onFound: (name: string) => void;
}

/**
 * A form's Save: whether it runs, the sentence it failed with, and `save`, which closes the form once the request
 * worked, unless more was typed meanwhile: the form then stays with it, and `unsaved` says so. A new item is there by
 * then, so the next Save changes it (`creating` is false) as long as its name is the same.
 *
 * When the answer to a new item's save is lost with the connection, the engine may have made the item, and another
 * Save would be refused because the name is taken. So the engine, once it is back, is asked for the item, and one
 * that holds what was sent is as good as an answer. Save can be pressed again while it is away: either save may then
 * close the form, and only the last one says why it stays open.
 */
function useSave<Draft extends { name: string }, Item>(
  draft: Draft,
  create: boolean,
  onClose: () => void,
  lost: LostSave<Draft, Item>,
) {
  const [error, setError] = useState<string>();
  const [saving, run] = usePending();
  const { typedSince, sent } = useTypedSince(JSON.stringify(draft));
  const saves = useRef(0);
  const name = draft.name.trim();
  const latestName = useRef(name);
  latestName.current = name;
  /** The names the form's new item was saved under, the last one last: the ref for the answers still to come. */
  const [names, setNames] = useState<readonly string[]>([]);
  const made = useRef(names);
  const creating = create && !names.includes(name);
  // Cancelled while it waits, the form must not close the one opened after it.
  const isOpen = useRef(false);
  useEffect(() => {
    isOpen.current = true;
    return () => {
      isOpen.current = false;
    };
  }, []);

  /** Resolves when the new item was made after all; rejects with what the form is to say when it wasn't. */
  const findLost = async (dropped: Error) => {
    const found = await untilAnswered(() => lost.find(name)).catch(() => undefined);
    if (found === undefined) throw dropped;
    if (!lost.holds(found, draft)) throw latestName.current === name ? new Error(lost.takenText(name)) : dropped;
    lost.onFound(name);
  };
  const save = (request: () => Promise<void>) => {
    const closeUnlessTyped = sent();
    let nth = 0;
    const start = () => {
      saves.current += 1;
      nth = saves.current;
      return request();
    };
    const saved = () => {
      if (!isOpen.current) return;
      setError(undefined);
      if (create) {
        made.current = [...made.current.filter((n) => n !== name), name];
        setNames(made.current);
      }
      closeUnlessTyped(onClose);
    };
    const stayOpen = (e: Error) => {
      // Refused because an earlier save made the item after all, which the form has said.
      const isMade = creating && made.current.includes(name);
      if (nth === saves.current && !isMade) setError(e.message);
    };
    setError(undefined);
    saveAndClose(run, start, saved).catch((e: Error) => {
      stayOpen(e);
      if (creating && connectionDropped(e)) findLost(e).then(saved, stayOpen);
    });
  };
  /** The form itself says what is wrong: a newer reason than an older save's. */
  const refuse = (problem: string) => {
    saves.current += 1;
    setError(problem);
  };
  const renamed = creating && names.length > 0;
  const again = renamed
    ? `Saved as ${names.at(-1)}. Press Save again to add it under the new name too.`
    : TYPED_SINCE_TEXT;
  return { error, setError, saving, creating, unsaved: typedSince ? again : undefined, save, refuse };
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
  onFound,
}: {
  start: SkillDraft;
  create: boolean;
  actions: EditorActions;
  onClose: () => void;
  /** A new skill turned out to be saved, after "The connection dropped." had shown: the page says so. */
  onFound?: (name: string) => void;
}): ReactNode {
  const [draft, setDraft] = useState(start);
  const { error, setError, saving, creating, unsaved, save, refuse } = useSave(draft, create, onClose, {
    find: (name) => actions.getSkill({ origin: 'user', name }),
    holds: holdsSkill,
    takenText: skillTakenText,
    onFound: (name) => {
      actions.changed();
      onFound?.(name);
    },
  });
  const form = useRef<HTMLFormElement>(null);
  const trash = useConfirmedDelete(() => actions.deleteSkill(draft.name), onClose, setError);
  const set = (part: Partial<SkillDraft>) => setDraft((d) => ({ ...d, ...part }));
  const submit = () => {
    const problem = skillDraftProblem(draft);
    if (problem) return refuse(problem);
    save(() => actions.saveSkill(skillSaveParams(draft, creating)));
  };
  return (
    <form
      ref={form}
      className="field-block"
      aria-label={create ? 'New skill' : `Edit the ${start.name} skill`}
      onSubmit={(e) => {
        e.preventDefault();
        submit();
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
      <ResultLine text={unsaved} />
      <ErrorLine text={error} onDismiss={() => setError(undefined)} next={firstField(form)} />
      {trash.confirming ? (
        <Confirm question="Move this skill to the trash?" action="Move to trash" doing="Moving…" confirm={trash} />
      ) : (
        <span className="row-actions">
          <Button variant="ghost" label="Cancel" onClick={onClose} />
          {!create && <Button ref={trash.askRef} variant="destructive" label="Delete" onClick={trash.ask} />}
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

/**
 * The fields of a server that runs as a program on this Mac. Each holds what quail runs as it is written, so it stands
 * from left to right whatever its first letter is, as an address does below.
 */
function ProgramFields({ draft, set }: { draft: ServerDraft; set: (part: Partial<ServerDraft>) => void }): ReactNode {
  return (
    <>
      <TextInput
        label="Command"
        dir="ltr"
        description="The program that starts the server, such as npx or uvx."
        value={draft.command}
        onChange={(command) => set({ command })}
      />
      <TextArea
        label="Arguments"
        dir="ltr"
        description="One per line."
        rows={3}
        value={draft.args}
        onChange={(args) => set({ args })}
      />
      <TextArea
        label="Environment"
        dir="ltr"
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
        dir="ltr"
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
        dir="ltr"
        value={draft.url}
        onChange={(url) => set({ url })}
        placeholder="https://mcp.example.com/mcp"
      />
      <TextArea
        label="Headers"
        dir="ltr"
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
 * way's fields, whether it is trusted and how long it may take to start. On or off is the row's switch, not a field
 * here: a new server is saved on, and an edit leaves it as it is by then. A config.toml server can also be removed, after asking. Saves and removals write config.toml;
 * servers pick them up on Restart servers. A server the form can't show exactly (`locked`) says so and isn't saved.
 */
export function ServerForm({
  start,
  create,
  actions,
  onChanged,
  onClose,
}: {
  start: ServerDraft;
  create: boolean;
  actions: EditorActions;
  /** A save or removal worked: the page offers Restart servers. */
  onChanged: (change: ServerChange) => void;
  onClose: () => void;
}): ReactNode {
  const [draft, setDraft] = useState(start);
  const { error, setError, saving, creating, unsaved, save, refuse } = useSave(draft, create, onClose, {
    find: actions.getServer,
    holds: holdsServer,
    takenText: serverTakenText,
    onFound: () => {
      actions.changed();
      onChanged('saved');
    },
  });
  const form = useRef<HTMLFormElement>(null);
  const removal = useConfirmedDelete(
    () => actions.removeServer(start.name),
    () => {
      onChanged('removed');
      onClose();
    },
    setError,
  );
  const set = (part: Partial<ServerDraft>) => setDraft((d) => ({ ...d, ...part }));
  const submit = () => {
    const params = serverSaveParams(draft, creating);
    if ('problem' in params) return refuse(params.problem);
    save(() => actions.saveServer(params).then(() => onChanged('saved')));
  };
  return (
    <form
      ref={form}
      className="field-block"
      aria-label={create ? 'New MCP server' : `Edit the ${start.name} server`}
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      {start.locked && <Text type="supporting">{start.locked}</Text>}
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
        inputMode="decimal"
        value={draft.startupTimeout}
        onChange={(startupTimeout) => set({ startupTimeout })}
        placeholder="30"
      />
      <ResultLine text={unsaved} />
      <ErrorLine text={error} onDismiss={() => setError(undefined)} next={firstField(form)} />
      {removal.confirming ? (
        <Confirm question="Remove this server from config.toml?" action="Remove" doing="Removing…" confirm={removal} />
      ) : (
        <span className="row-actions">
          <Button variant="ghost" label="Cancel" onClick={onClose} />
          {!create && <Button ref={removal.askRef} variant="destructive" label="Remove" onClick={removal.ask} />}
          <Button
            type="submit"
            variant="primary"
            label={saving ? 'Saving…' : 'Save'}
            isDisabled={saving || start.locked !== undefined}
          />
        </span>
      )}
    </form>
  );
}

/** A config.toml server's form, once its definition has loaded from the engine. */
export function ServerEditor({
  name,
  actions,
  onChanged,
  onClose,
}: {
  name: string;
  actions: EditorActions;
  onChanged: (change: ServerChange) => void;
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
      onChanged={onChanged}
      onClose={onClose}
    />
  );
}
