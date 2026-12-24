import type { ExtensionSkillRow, McpServerDefinition, McpServerStatus } from '../../src/engine/protocol/results';
import type { EnableTarget, ServerSaveParams, skillSaveParams } from './extensionspage';
import type { Request } from './views/page';

/*
 * What the Extensions page asks the engine, and the state its rows share. Kept out of the views so the views only
 * draw, and so a test can hand the views its own actions.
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
  /** Runs after each change. A form calls it for one that was made though its answer was lost. */
  changed: () => void;
}

/**
 * Everything the Extensions page asks the engine to do. Each one rejects with the engine's sentence when it is
 * refused, so the page can show it; a change also tells the page to reload and to say that it applies to the next
 * conversation.
 */
export interface ExtensionActions extends EditorActions {
  enable: (target: EnableTarget, enabled: boolean) => Promise<void>;
  /** Restart servers: the statuses the engine returns for every server it runs now. */
  restart: () => Promise<McpServerStatus[]>;
}

/** The page's actions over `request`; after each change, `changed` runs (the banner and a reload). */
export function extensionActions(request: Request, changed: () => void): ExtensionActions {
  return {
    changed,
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

/** Which editor is open: a new skill or server (key `new`), or the one for a row (by its key). One at a time. */
export type Editing = { kind: 'skill' | 'server'; key: string } | undefined;

/** A skill row's key: origin, name and file, since a shadowed skill shares its name with the one that won. */
export const skillKey = (s: Pick<ExtensionSkillRow, 'origin' | 'name' | 'file'>) => `${s.origin}/${s.name}/${s.file}`;

/** What a config.toml server change was, for the page's Restart servers offer. */
export type ServerChange = 'saved' | 'removed';

/** What a switch was asked to do. */
export interface SwitchChange {
  target: EnableTarget;
  enabled: boolean;
}

/** What the rows need from the page: whether they may change anything, the open editor, and how to report back. */
export interface RowContext {
  canEdit: boolean;
  actions: ExtensionActions;
  /** A switch's change failed, with the sentence that says why. */
  onNotSwitched: (change: SwitchChange, message: string) => void;
  editing: Editing;
  setEditing: (editing: Editing) => void;
  /** A config.toml server was saved or removed: the page offers Restart servers. */
  onServerChanged: (change: ServerChange) => void;
}

/** Whether `kind`'s editor for `key` is the open one. */
export const isEditing = (ctx: Pick<RowContext, 'editing'>, kind: 'skill' | 'server', key: string) =>
  ctx.editing?.kind === kind && ctx.editing.key === key;
