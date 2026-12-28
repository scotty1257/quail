import { NOT_ALLOWED_UNATTENDED } from '../interaction/refusals';
import { resolveToolName, TOOL_NAMES } from '../llm/toolnames';
import { ASK_USER } from '../tools/ask';
import { MOST_CALLS, type Openable } from '../tools/openable';
import type { Risk, ToolDef } from '../tools/registry';
import { SKILL_TOOL } from '../tools/skill';
import { traitsOf } from '../tools/traits';
import { WEB_SEARCH } from '../tools/web';
import type { Approval } from './approval';
import type { Refusal } from './toolcall';

/**
 * A turn nobody watches: a schedule started it (src/schedule/run.ts), so there is no one to ask and no one who would
 * see it go wrong. It may look things up, and nothing else. Neither an allow rule, `autoApproveNetwork`, auto mode nor an
 * MCP server's `trust` changes that, since each was given for conversations with the owner in front of them.
 *
 * What counts is what a tool says of itself (ToolTraits.readsOnly), and one that says nothing is refused. Its risk
 * can't stand in for that: 'safe' covers saving a memory, and ending a job.
 *
 * Looking up can still send something out, and the model reads what others wrote. So it opens no address that it wrote
 * itself or found on a page, and only so many in all (Openable), and once it has read a file, whichever it is, it asks
 * nothing of the network (fileRead).
 */

/** A question: the turn has to go on, so the model gives the answer its owner would have. */
const NOT_ASKED =
  'Nobody is here to answer: ask_user was not asked. Decide yourself, and say in your answer what you chose and why.';

const notRun = (call: string) =>
  [
    `A scheduled run may only look things up: ${call} was not run.`,
    'Nobody is here to allow it, so do not try it another way.',
    'Say in your answer what it would have saved or done, for the user to do themselves.',
  ].join(' ');

const notOpened = (call: string) =>
  [
    `A scheduled run opens only addresses it was given: ${call} was not run, since that address is neither in the user's prompt nor a web_search result.`,
    "Links and addresses on a page can't be opened.",
    'Use web_search to find the page, and give fetch_url an address from its results exactly as it is written there.',
  ].join(' ');

const usedUp = (tool: string) =>
  [
    `A scheduled run may use ${tool} ${MOST_CALLS} times, and this one has: it was not run.`,
    'Answer with what you have, and say in your answer what you could not look up.',
  ].join(' ');

/**
 * Why an unattended turn doesn't run this call, in words for the model; undefined when it only looks something up. One
 * that asks the web is counted then, so this is asked once for each call.
 */
export function unattendedRefusal(
  tool: ToolDef,
  args: Record<string, unknown>,
  o: { risk: Risk; label: string; openable: Openable | undefined },
): string | undefined {
  if (tool.name === ASK_USER) return NOT_ASKED;
  const { readsOnly, opensAddress } = traitsOf(tool);
  const call = `${tool.name} ${o.label}`.trim();
  const reads = readsOnly?.(args) === true && (o.risk === 'safe' || o.risk === 'network');
  if (!reads) return notRun(call);
  if (opensAddress && !o.openable?.mayOpen(opensAddress(args))) return notOpened(call);
  const isCounted = !!opensAddress || tool.name === WEB_SEARCH;
  return isCounted && !o.openable?.spend(tool.name) ? usedUp(tool.name) : undefined;
}

/**
 * What a call read of the owner's files, as a phrase for the egress guard (callTaint), which with the owner there lets
 * their own project pass. An unattended turn's project is their home folder, so no file is only a project's.
 */
export function fileRead(tool: ToolDef, args: Record<string, unknown>): string | undefined {
  const { showsPath } = traitsOf(tool);
  if (tool.name === SKILL_TOOL) return typeof args.file === 'string' ? `read ${args.file}` : undefined;
  if (!showsPath) return undefined;
  return `${showsPath} ${typeof args.path === 'string' ? args.path : 'the home folder'}`;
}

/**
 * Why it doesn't run a call that would ask, though it only reads: the file may hold a secret, an ask rule covers it, or
 * the conversation has read something that must not leave the Mac.
 */
export function needsAnswer(name: string, label: string, need: Approval): string {
  return [
    `Nobody is here to say yes: ${`${name} ${label}`.trim()} was not run.`,
    `It needs the user's yes${need.reason ? ` (${need.reason})` : ''}.`,
    'Go on without it, and say in your answer what you could not look up.',
  ].join(' ');
}

/** The tool of quail's own that a call asks for, by any name it is known by. Undefined for a name no tool has. */
export function ownToolAsked(asked: string): string | undefined {
  const all = new Set(TOOL_NAMES);
  const { name } = resolveToolName(asked, all);
  return all.has(name) ? name : undefined;
}

/**
 * The same for a call of one of quail's own tools that this session wasn't given (createSession leaves out those it
 * could never use): "unknown tool" would send the model looking for another name. Undefined for a name no tool has.
 */
export function notOffered(asked: string): Refusal | undefined {
  const name = ownToolAsked(asked);
  if (!name) return undefined;
  // By the name it was called by, which a reopened conversation looks for (refusedAs in storedcall.ts).
  const history = name === ASK_USER ? NOT_ASKED : notRun(asked);
  return {
    history,
    shown: { label: '', output: history, summary: NOT_ALLOWED_UNATTENDED },
    refused: 'unknown_tool',
  };
}

/** The line of a message's <context> that tells the model how this turn is different. */
export const UNATTENDED_LINE = [
  'This message comes from a schedule the user set up. They are not at the computer and read your answer later.',
  'So finish in one go: ask nothing, and use tools only to look things up. Nothing can be saved, changed or run.',
  'Search the web before you read files: after that the network is off. Open only addresses that the user wrote or web_search found, not links on a page.',
  'What is left for the user to do goes in the answer.',
].join(' ');
