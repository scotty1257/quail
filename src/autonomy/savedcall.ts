import { homedir } from 'node:os';
import { approvalFor } from '../agent/approval';
import { type Config, readConfig } from '../config';
import { configPath } from '../paths';
import { type Rules, unattendedSettings } from '../settings';
import { effectTool } from '../tools/assistant/effecttools';
import { parseArgs, type ToolContext, type ToolDef } from '../tools/registry';
import { proposedFolder } from '../tools/shell';
import { contextWithoutSession, type EffectSource } from './actions';
import type { Json } from './digest';
import type { EffectDraft, EffectRow } from './effect';

/**
 * A saved call, looked at again: what it would do if it were made now. A card can wait for a week, and in that time the
 * settings, the tool and the thing it is about can all change (docs/superpowers/specs/2026-12-27-assistant/01-core.md,
 * 7.2). Nothing here acts.
 */

type Args = { readonly [name: string]: Json };

/** A call the tool understood, with what it would do. */
export interface SavedCall {
  tool: ToolDef;
  /** As the tool takes them. */
  args: Record<string, unknown>;
  /** As a row keeps them. */
  kept: Args;
  draft: EffectDraft;
  ctx: ToolContext;
}

/** Whether the owner was there when it was proposed: in a chat, or with live voice. */
export const isFromChat = ({ origin }: Pick<EffectRow, 'origin'>): boolean => origin === 'chat' || origin === 'live';

const sourceOf = (row: EffectRow): EffectSource => ({
  ...{ origin: () => row.origin, cause: row.cause, model: () => row.model, session: () => row.session },
  ...{ mission: row.mission ?? undefined, job: row.job ?? undefined, run: row.run ?? undefined },
});

/**
 * What the tool was asked with the first time. In a chat some give another place, such as the list set as default. A
 * command runs in the folder of its session, which only the row's place names: the owner's rules there count as well.
 */
function contextOf(row: EffectRow, config: Config, signal: AbortSignal): ToolContext {
  const bare = contextWithoutSession(sourceOf(row), row.control, signal, config);
  const folder = row.kind === 'command.run' ? proposedFolder(row.scope) : undefined;
  const ctx = folder === undefined ? bare : { ...bare, cwd: folder };
  if (!isFromChat(row)) return ctx;
  return { ...ctx, background: undefined, carries: () => ({ ...ctx.carries(), background: false }) };
}

/**
 * The call of a row, or the same with other arguments, as its tool sees it today. `problem`: why it can't be made, in
 * the tool's own words. It throws when the settings can't be read.
 */
export function askTool(
  row: EffectRow,
  args: Args = row.args,
  { config = readConfig(configPath()), signal = new AbortController().signal } = {},
): SavedCall | { problem: string } {
  const tool = effectTool(row.tool);
  if (!tool) return { problem: "This quail can't do that. A newer one wrote it." };
  const ctx = contextOf(row, config, signal);
  const parsed = parseArgs(tool, { ...args });
  if (!parsed.ok) return { problem: parsed.error };
  const asked = (tool.fixArgs ? tool.fixArgs(parsed.args as never) : parsed.args) as Record<string, unknown>;
  const draft = tool.effect?.(asked as never, ctx);
  if (!draft) return { problem: 'This would leave nothing behind.' };
  return 'problem' in draft ? draft : { tool, args: asked, kept: draft.args ?? (asked as Args), draft, ctx };
}

/** The owner's rules where no session makes the call. Reading them starts git, and waits for it. */
export const rulesNow = (config: Config, cwd = homedir()): Rules => unattendedSettings(config, cwd).rules;

/**
 * What the owner's rules say of it. `asks`: why it has to be asked about each time, in the words of the rule or tool.
 * `rules`: for whoever looks at many rows at once and has read them already.
 */
export function rulesOn(
  { tool, args, draft, ctx }: SavedCall,
  rules = rulesNow(ctx.config, ctx.cwd),
): { denied: boolean; asks?: string } {
  const risk = typeof tool.risk === 'function' ? tool.risk(args as never, ctx) : tool.risk;
  const need = approvalFor(tool, args, risk, { rules, cwd: ctx.cwd, ctx, auto: false, allowed: new Set() });
  return { denied: need.deny !== undefined, asks: need.reason ?? draft.asks };
}
