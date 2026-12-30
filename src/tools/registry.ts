import type { Tool } from 'ollama';
import { z } from 'zod';
import type { BackgroundHost } from '../autonomy/background';
import type { EffectDraft } from '../autonomy/effect';
import { type DataKind, kindsIn, type Label } from '../autonomy/label';
import type { Config } from '../config';
import type { FileSide } from '../git/fileside';
import type { CardDisplay } from '../interaction/card';
import type { Source } from '../interaction/citations';
import type { FinanceDisplay } from '../interaction/finance';
import type { MapDisplay } from '../interaction/map';
import type { SpentOn } from '../interaction/turnstats';
import type { WeatherDisplay } from '../interaction/weather';
import { type Doubt, doubtAbout, doubtIn, readArguments, strongerDoubt } from '../llm/nearjson';
import type { Carried } from '../llm/share';
import { ARGUMENT_KEYS, renameAliases } from '../llm/toolnames';
import type { Mockups } from '../mockup/mockups';
import type { Viewer3d } from '../model3d/viewer';
import type { Offline } from '../sandbox';
import type { RequestCost } from '../util/cost';
import type { FilePlace } from '../util/plainfile';
import { headText, tailText } from '../util/text';
import type { EnvValues } from './envvalues';
import type { Openable } from './openable';
import { registerBuiltin, registeredTool, type ToolTraits } from './traits';

export {
  type ToolTraits,
  traitsByName,
  traitsFor,
  traitsOf,
  UNKNOWN_TRAITS,
} from './traits';

/**
 * safe    — read-only, local: always runs
 * network — reads from the internet: runs unless config.autoApproveNetwork = false
 * write   — changes files: asks unless auto mode
 * exec    — runs a shell command: asks unless auto mode (dangerous commands always ask)
 */
export type Risk = 'safe' | 'network' | 'write' | 'exec';

export interface PlanStep {
  text: string;
  status: 'pending' | 'in_progress' | 'done';
}

export interface ToolContext {
  cwd: string;
  config: Config;
  signal: AbortSignal;
  /** The session's model, for a tool that has a background job of its own to do (SessionJob.inUse). */
  model?: string;
  /** The conversation the call belongs to (a subagent's is its parent's): whose /undo can revert what it writes. */
  conversation?: string;
  /**
   * Run shell commands inside the OS sandbox: set for those that run without a question. `'reads'` is for one that only
   * reads, in every mode and in any folder: the project is closed to its writes as well (sandbox.ts readingProfile).
   */
  sandbox?: boolean | 'reads';
  /**
   * Set once the conversation is tainted (src/agent/egress.ts): a command in either sandbox runs with the network off,
   * and a failed one that does more than read gets the note saying why and how to let it out.
   */
  offline?: Offline;
  /** The session is in plan mode, which refuses every command that may write: what a tool advises must not be one. */
  planMode?: boolean;
  /** The file as it was when the owner was asked about this call (fileAskedAbout). Unset when nobody was asked. */
  askedAbout?: AskedAbout;
  /** What the project's environment files hold as this call starts, for a background command's output (see Job). */
  envAtStart?: EnvValues;
  /**
   * Whether deleting these absolute real paths (inside the project) can be undone, by /rewind or because they are
   * build output. Unset when checkpoints are off, and then `rm -r`/`rm -f` always asks.
   */
  deleteRecoverable?: (paths: string[]) => boolean;
  /**
   * The user sees this conversation where quail draws its cards (Session.tellsOfCards), so a tool may tell the model
   * that what it found is on one. Unset, it may not: nothing says there is a card, or the user listens to the reply.
   */
  drawsCards?: boolean;
  /** The session's plan (the plan tool reads and updates it). */
  plan?: PlanStep[];
  setPlan?: (steps: PlanStep[]) => void;
  /** Run a subagent with a fresh context; resolves to its final report. */
  spawnAgent?: (
    agent: string,
    task: string,
    signal: AbortSignal,
    progress: (text: string) => void,
  ) => Promise<ToolResult>;
  /**
   * Put a question and some files' text to the heavy model (ask_expert). The session makes the request and counts what
   * it cost; it throws when the request fails. Unset where there is no session to ask through.
   */
  askExpert?: (model: string, question: string, files: readonly ExpertFile[]) => Promise<ExpertAnswer>;
  /** What askExpert would send `model` of each of these files with this question, for the owner to be told of it first. */
  expertSends?: (model: string, question: string, files: readonly ExpertFile[]) => SentText[];
  /** How many more questions this turn may put to it. */
  expertQuestionsLeft?: number;
  /**
   * The real paths of the files the owner was asked about, for a call that takes several (ToolTraits.readsFiles), as
   * they were when the question opened: a name can lead to another file by the time of the yes. Unset when nobody was
   * asked.
   */
  approvedFiles?: readonly string[];
  /** What the question showed of what the call sends (ToolDef.sendShown), for its preview and for the call once allowed. */
  shownSend?: ShownSend;
  /**
   * What the owner has just said yes to, for a call whose question said what a yes covers (AlwaysAsk.covers). `once`:
   * their yes was to this one call, which the model wrote as text, and covers nothing after it.
   */
  approvedFor?: { what: string; once: boolean };
  /**
   * The sites whose pages the conversation read where the owner may be signed in: the browser's pages go to no further
   * one in this call without a yes (EgressPolicy.signedInRead).
   */
  signedInRead?: readonly string[];
  /**
   * The addresses the owner typed and those a search gave, which the web tools add to. A turn nobody watches opens no
   * other, and a chat that has read the owner's calendar asks before another (EgressPolicy).
   */
  openable?: Openable;
  /** What the conversation has read by now (LabelGuard): what the model writes down is made from it. */
  hasRead?: Label;
  /** Set in a session that works in the background: its run. There an act is proposed (ToolDef.effect). */
  background?: BackgroundHost;
  /** What a request that takes the conversation along would hold, for the door to a model (src/llm/share.ts). */
  carries(): Carried;
  /** Whether the session's model may be shown this kind of the owner's data, for a tool that would bring it. */
  mayRead(kind: DataKind): boolean;
  /** Live one-line progress for long tools (shown in place of the spinner label). */
  progress?: (text: string) => void;
  /**
   * Counts what a request the tool made to `model` cost, as part of the turn's. Said as soon as it is known, and not in
   * the result: a call that fails or is stopped may have been paid for as well.
   */
  paidFor?: (on: SpentOn, cost: RequestCost, model: string) => void;
  /** Whether the conversation holds the owner's money records (Session.holdsMoney): a tool then asks no hosted model. */
  holdsMoney?: boolean;
  /**
   * For the money tool. `refusal` says why this turn may not read the records, and `hold` keeps the conversation on this
   * Mac from then on, so it is called before anything is read. Unset where there is no session: nothing is read then.
   */
  money?: { refusal: () => Promise<string | undefined>; hold: () => void };
  /** True when this exact tool output is still in the conversation (lets read_file skip re-sending a file). */
  inContext?: (tool: string, output: string) => boolean;
  /** The first line of `text`, the content of the file at real path `abs`, the model wasn't shown (src/agent/seen.ts). */
  firstUnseenLine?: (abs: string, text: string) => number | undefined;
  /** Whether `answer`, one of read_file about that file, shows more of it than firstUnseenLine will go by without it. */
  showsMore?: (abs: string, answer: string) => boolean;
  /**
   * Whether this much text fits in the answer of one tool call, or in the conversation as well when it is read in
   * parts, before compaction takes the first of them out.
   */
  fits?: (text: string, place: 'answer' | 'context') => boolean;
  /** True when deny or ask rules cover this file for this tool, so a search leaves it out of what it shows. */
  readBlocked?: (tool: string, abs: string) => boolean;
  /**
   * Whether the session's current model can see images and may have those of this call (the screen tool's screenshot
   * answers in words when not). A hosted model gets some tools' alone, once the owner says so (isShareable): a tool
   * that takes its picture of a file says which file that was, as it was opened.
   */
  canSeeImages?: (of?: FilePlace) => Promise<boolean>;
  /** The conversation's 3D viewer (the part and scene view3d works on); kept across /code and /chat. */
  viewer3d?: Viewer3d;
  /** The conversation's mockups (the sets the mockup tool shows); kept across /code and /chat. */
  mockups?: Mockups;
}

/** The kinds of the owner's data in something with this label that the session's model may not have. */
export const keptOf = (label: Label, ctx: Pick<ToolContext, 'mayRead'>): DataKind[] =>
  kindsIn(label).filter((kind) => !ctx.mayRead(kind));

/** What a call would send out, as the question to the owner showed it (ToolDef.sendShown). */
export interface ShownSend {
  /** The model it would go to; undefined when there was none. */
  model?: string;
  files: readonly ShownFile[];
}

/** A file of a call as the question to the owner showed it. */
export interface ShownFile {
  /** The name the call has for it. */
  file: string;
  /** Its real path; undefined when that can't be told. */
  real?: string;
  /** What the question says of it after its name: its size and how much of it goes, or why it can't be sent. */
  says: string;
  /** Tells its content and size from any other; undefined when nothing of it could be sent. */
  mark?: string;
}

/** A file for the heavy model to read with a question: its name, and as many of its lines as were read. */
export interface ExpertFile {
  name: string;
  /** The document whose text the lines are (`a PDF with 3 pages`); undefined for a text file, whose own they are. */
  textOf?: string;
  lines: string[];
  /** How many lines the file has; undefined when reading stopped before its end. */
  total?: number;
}

/** What the heavy model gets of an ExpertFile: how much text, and where it ends when that isn't all of it. */
export interface SentText {
  bytes: number;
  /** The last line that goes, when more follow it; 0 when only a part of the first line does. */
  cutAfter?: number;
}

/** What came back from the heavy model. */
export interface ExpertAnswer {
  /** Its answer, '' when it wrote none; undefined when the reply broke off or stalled. */
  text?: string;
  /** The answer stopped before its end, at its token limit or because the provider stopped it. */
  cut: boolean;
  /** What was left out of the question or the files to fit them in the request, a sentence each. */
  leftOut: string[];
}

/** What was at the real path `abs` when a question about changing it opened: the diff the owner saw was made from it. */
export interface AskedAbout {
  /** The path the question named. By the time of the yes a link there can lead to another file than `abs`. */
  named: string;
  abs: string;
  side: FileSide;
}

/** A change to a file: hashes of what it held before ('' when there was no file) and what it holds now. */
export interface WroteFile {
  path: string;
  was: string;
  is: string;
}

export interface ToolResult {
  /** What the model sees. */
  output: string;
  /** One-line summary for the UI. */
  summary?: string;
  /** Optional rich detail (e.g. a colored diff) for the UI. */
  display?: string;
  isError?: boolean;
  /**
   * The call did its job, but a check that ran after it failed (the automatic check after an edit, or the language
   * server's compiler errors) and the model was told to fix it. It is neither a clean success nor a failure, so a
   * client should draw it apart from both. Never set together with `isError`.
   */
  warning?: boolean;
  /**
   * task: the subagent changed files (a successful edit_file or write_file), so the parent's turn counts as edited and
   * its automatic check runs on them.
   */
  edited?: boolean;
  /** task: a call that the subagent wrote as text didn't run, and the owner said yes to none since (Session.textHeldBack). */
  textHeldBack?: boolean;
  /**
   * jobs output: the job is still running or had new output, so asking again can give a different answer. The
   * repeated-call guard then counts the call like a change instead of a repeat.
   */
  progressed?: boolean;
  /** With `progressed`: only because the job is still running; it printed nothing new. */
  idle?: boolean;
  /**
   * With ToolDef.changes: the call left what this tool shows different from before it (view3d zoomed in by 2), so the
   * same call again goes further. The repeated-call guard then counts it afresh, and no other tool's calls.
   */
  moved?: boolean;
  /**
   * With ToolDef.rereads: what this tool's steps act on, as the call found it (screen look: the window's controls and
   * where they are). A step like a scroll can't say itself whether it did anything, so the repeated-call guard compares
   * the looks before and after it. The guard reads it and nobody else: it never reaches the model or a client.
   */
  shows?: string;
  /** `shows` is only the first part of what there is: when it stays the same, the rest may still have changed. */
  showsPart?: boolean;
  /**
   * edit_file and write_file: the file the call changed, with a hash of its content before and after. By it the
   * repeated-call guard tells an edit that made something new from one that undoes another. It stays with the guard.
   */
  wrote?: WroteFile;
  /**
   * What this result brings into the conversation, for a tool that knows it only afterwards. It wins over
   * ToolDef.brings, and stays with the guard as that does.
   */
  brings?: Label;
  /**
   * The row of `effects` the call wrote (src/autonomy/actions.ts), so a transcript can offer to take it back. The tool
   * runner sets it, and the model never sees it.
   */
  effect?: number;
  /**
   * The key of that row, kept beside the stored result. `effect` is shown only while the row with that id has this key:
   * a database put back from an older copy gives the id to another row. Neither a model nor a client ever gets it.
   */
  effectKey?: string;
  /** The file that the picture in `images` shows, as it was opened. It stays with the rule for hosted models (isShareable). */
  pictureOf?: FilePlace;
  /** What the owner is told about the call, beside its row: quail didn't do what they allowed. The model never sees it. */
  ownerNotice?: string;
  /** Don't show this result in the transcript. */
  hidden?: boolean;
  /**
   * run_command: quail's sandbox stopped a write or the opening of something private (SandboxBlock). The session offers
   * to run the command again outside the sandbox; the model never sees this field, only the hint in `output`.
   */
  sandboxBlocked?: {
    path?: string;
    also?: string[];
    changed?: string;
    unclear?: string;
    launch?: string;
    disks?: boolean;
  };
  /**
   * run_command: the whole result when `output` holds a summary of it (a long failing test run). The session saves it
   * to the scratch file the result then names, and drops it; the model sees only `output`.
   */
  fullOutput?: string;
  /**
   * browser: the sites of the pages it showed where the owner may be signed in, which the egress guard counts as
   * private reads (EgressGuard.readPage), and whose picture never goes to a hosted model. For those two only: it never
   * reaches the model or a client.
   */
  signedInSites?: string[];
  /** Base64 pictures the model sees with the result (a screenshot); kept out of the transcript and saved sessions. */
  images?: string[];
  /**
   * The places or route the result is about, for the clients to show (the terminal's Maps link, the page's map),
   * built with buildMapDisplay. The model never sees it: `output` is all that goes into the conversation.
   */
  map?: MapDisplay;
  /**
   * The pages a search found, numbered by position as the model was given them, so the clients can link the answer's
   * `[1]` to the first (built with buildSources). Like `map`, the model never sees it.
   */
  sources?: Source[];
  /**
   * Pictures for the user, saved with saveToolImage (src/tools/toolimages.ts). Like `map`, the model never sees them:
   * the terminal prints each path and the page draws the file.
   */
  shownImages?: ShownImage[];
  /**
   * The forecast the weather tool fetched, with its hours when it was asked about part of a day, for the clients'
   * weather card, built with buildWeatherDisplay. Like `map`, the model never sees it.
   */
  weather?: WeatherDisplay;
  /**
   * The prices or company figures a finance tool fetched, for the clients' finance card, built with buildQuoteDisplay
   * or buildCompanyDisplay. Like `map`, the model never sees it.
   */
  finance?: FinanceDisplay;
  /**
   * A table, calculation, page, list, set of matches or problems, JSON tree or clock for the clients to draw, built
   * with the builders in src/interaction/card.ts. Like `map`, the model never sees it. A failed call keeps it only
   * when cardSurvivesFailure says so.
   */
  card?: CardDisplay;
}

/** A picture a tool saved for the user to see: its absolute path, and its type from its bytes. */
export type ShownImage = { path: string; mime: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' };

/**
 * The built-in tool of this name, when one has been defined; undefined for an MCP tool or an unknown name. Code that
 * has only a name to go on (permission rules, a stored transcript, the transcript's colours) reads traits through it.
 */
export function builtinTool(name: string): ToolDef | undefined {
  return registeredTool(name) as ToolDef | undefined;
}

/** Why a call is confirmed even in auto mode, and what the yes then covers beyond the call: a site, by its name. */
export interface AlwaysAsk {
  reason: string;
  covers: string;
}

/** The one site a call sends something to (ToolDef.sendsTo), as the egress guard judges it. */
export interface Destination {
  /** Its name, which a yes is kept under. */
  site: string;
  /** The owner said yes to it in this conversation. */
  allowed: boolean;
  /** Whether another site is the same one to its owner, as the two share their cookies. */
  isSame(other: string): boolean;
}

export interface ToolDef<S extends z.ZodObject = z.ZodObject> {
  name: string;
  description: string;
  schema: S;
  risk: Risk | ((args: z.infer<S>, ctx: ToolContext) => Risk);
  /** What kind of tool it is (see ToolTraits). Undefined means UNKNOWN_TRAITS: an MCP tool's or a test's. */
  traits?: ToolTraits;
  /**
   * Repairs arguments a model commonly gets wrong in a known way, before any permission check sees them. Pure: no I/O.
   */
  fixArgs?: (args: z.infer<S>) => z.infer<S>;
  /** Short human label for the call, e.g. the path or command. */
  label?: (args: z.infer<S>) => string;
  /** Something to show before asking for approval (a diff, the command…). */
  preview?: (args: z.infer<S>, ctx: ToolContext) => Promise<string | undefined>;
  /**
   * What this call reads that must not leave the machine, for the egress guard (a phrase after "this conversation",
   * as callTaint returns). For a tool that reads files by its own rules rather than by a `path` (skill). It counts as a
   * secret (Reads), but for a tool that leaves out an ordinary file outside the project when it is asked for
   * `secretsOnly` (readsOf). The arguments are raw: the egress guard also scans calls in a saved conversation that never
   * passed validation.
   */
  readTaint?: (args: Record<string, unknown>, cwd: string, secretsOnly?: boolean) => string | undefined;
  /**
   * What a call brings into the conversation: whose words, and which of the owner's private data (LabelGuard). By it
   * quail decides what may leave the conversation afterwards. Never sent to a model. A tool that says nothing here, nor
   * in its result, brings UNLABELLED.
   */
  brings?: (args: z.infer<S>) => Label;
  /**
   * The site a call sends something to, for the egress guard: `true` when that can't be told, undefined for a call that
   * sends nothing. For a tool that sends to one site at a time (browser): going on in a site whose page the
   * conversation read tells no other one, and one yes to a further site is enough (EgressGuard.taintBeside).
   */
  sendsTo?: (args: Record<string, unknown>) => Destination | true | undefined;
  /**
   * The call reads state that other calls change (screen look): the repeated-call guard restarts its per-turn count
   * whenever a call that changes something succeeds, so checking after every action isn't taken for a loop.
   */
  rereads?: (args: Record<string, unknown>) => boolean;
  /**
   * The call changes what this tool's own `rereads` calls read, though nothing in the project (view3d opens another
   * part): the repeated-call guard counts this tool's other calls afresh when it succeeds, and no other tool's.
   */
  changes?: (args: Record<string, unknown>) => boolean;
  /**
   * Making the call once too often does no harm (a scroll or Tab on the screen, not a click or Return: "Add" pressed ten
   * times adds ten). So the repeated-call guard lets it go on when a look can't show what it did (ToolResult.showsPart).
   * Asked only of a call that succeeded.
   */
  safeToRepeat?: (args: Record<string, unknown>) => boolean;
  /**
   * The file a call reads when its arguments name none (view3d's actions on the open part): the permission rules
   * then judge the call as if it had that `path`, so a deny or ask rule on the file covers it as it covers read_file.
   */
  ruleTarget?: (args: z.infer<S>, ctx: ToolContext) => string | undefined;
  /**
   * What this call would leave behind, or undefined for one that only looks. Works from the arguments and quail's own
   * database alone: no network, no model, no clock. A value that steers (who, which list) is looked up here from a row
   * where there is one. `problem`: why there can't be such an act, for the model to correct its call. It may name what
   * was looked up: the conversation has then read what `brings` says. In the background, and in a chat for a kind with
   * `inChats`, the act is done by src/autonomy/run.ts and run() is not called. No part of the tool's schema.
   */
  effect?: (args: z.infer<S>, ctx: ToolContext) => EffectDraft | { problem: string } | undefined;
  /**
   * The answer to a call that can't go ahead as it stands, found without changing anything. It is asked for before the
   * owner is, so nobody reads a diff and approves it only to see it refused. run() has to check again: what the call
   * is about may change while the owner decides.
   */
  refusal?: (args: z.infer<S>, ctx: ToolContext) => Promise<ToolResult | undefined>;
  /**
   * What a call would send and to which model, looked at as the owner is about to be asked. The preview shows it so, and
   * run() sends nothing once any of it differs: a yes covers what they saw, and a file, how much of it fits and the
   * model can all change while they decide.
   */
  sendShown?: (args: z.infer<S>, ctx: ToolContext) => Promise<ShownSend>;
  /** Returns a reason when the call must be confirmed even in auto mode. */
  alwaysAsk?: (args: z.infer<S>, ctx: ToolContext) => string | AlwaysAsk | undefined;
  /**
   * Whether an earlier yes covers this call for as long as the conversation lasts (a site of the browser tool), so it
   * runs without asking even where network calls ask. An ask rule, the egress guard and a call written as text still
   * ask.
   */
  covered?: (args: z.infer<S>, ctx: ToolContext) => boolean;
  run: (args: z.infer<S>, ctx: ToolContext) => Promise<ToolResult | string>;
  /** Token cap for this tool's output (default: tools.maxOutputTokens). */
  maxOutputTokens?: number;
  /** How the model can see output that was cut, e.g. "read_file again with offset/limit". */
  outputHint?: string;
  /** "extra": not declared to the model up front; reachable through tool_search / call_tool (see tools/meta.ts). */
  tier?: 'core' | 'extra';
}

/**
 * A tool quail defines itself. One that declares traits is registered by name (see builtinTool), so code holding only
 * a name reads the same traits; the first definition of a name keeps it.
 */
export function defineTool<S extends z.ZodObject>(def: ToolDef<S>): ToolDef {
  const tool = def as unknown as ToolDef;
  registerBuiltin(tool);
  return tool;
}

/**
 * What a call to the MCP server of this name brings: its words, and quail can't tell what of the owner's is in them. A
 * saved writer has no spaces in it (parseLabel).
 */
export const labelOfServer = (server: string): Label => ({
  writers: [`mcp:${server.replace(/\s+/g, '_')}`],
  holds: { other: [] },
});

/**
 * A tool from outside quail (an MCP server's): never registered, so its name can't borrow a built-in's traits. What it
 * gives is the words of `server`.
 */
export function defineExternalTool<S extends z.ZodObject>({
  server,
  ...def
}: ToolDef<S> & { server?: string }): ToolDef {
  const label = server ? labelOfServer(server) : undefined;
  return { ...def, ...(label && { brings: () => label }) } as unknown as ToolDef;
}

function clean(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(clean);
  if (!schema || typeof schema !== 'object') return schema;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === '$schema' || k === 'additionalProperties') continue;
    if ((k === 'minimum' || k === 'maximum') && Math.abs(v as number) >= Number.MAX_SAFE_INTEGER) continue;
    out[k] = clean(v);
  }
  return out;
}

export function toOllamaTool(t: ToolDef): Tool {
  return {
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: clean(z.toJSONSchema(t.schema)) as Tool['function']['parameters'],
    },
  };
}

/**
 * Reads a boolean the way small models write one: Python's True, yes, 1. Anything else comes back unchanged so zod
 * rejects it; reading it as false would quietly drop the flag (run_command background: "True" ran in the foreground).
 */
export function boolFromString(v: string): boolean | string {
  const s = v.trim().toLowerCase();
  if (['true', 'yes', '1'].includes(s)) return true;
  if (['false', 'no', '0'].includes(s)) return false;
  return v;
}

/** Parses a JSON string for an array or object field; anything else comes back unchanged for zod to reject. */
function jsonFromString(v: string, type: 'array' | 'object'): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(v);
  } catch {
    return v;
  }
  if (type === 'array') return Array.isArray(parsed) ? parsed : v;
  const isObject = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
  return isObject ? parsed : v;
}

const SHELLS = new Set(['bash', 'sh', 'zsh', '/bin/bash', '/bin/sh', '/bin/zsh']);
const SHELL_FLAGS = new Set(['-c', '-lc']);
const PLAIN_WORD = /^[A-Za-z0-9_./:=@%+-]+$/;

/**
 * Turns an argv array into the command line it stands for. Codex-trained models send run_command's command as
 * ["bash", "-lc", "npm test"]; that becomes the script itself, so the command analysis and approvals see the real
 * command. Any other word is single-quoted (with ' written as '\'') so the shell reads it exactly as sent, with no
 * expansion. Only a 3-element shell call is unwrapped: a longer one could pass more words to the script.
 */
export function argvToCommand(argv: string[]): string {
  if (argv.length === 3 && SHELLS.has(argv[0]) && SHELL_FLAGS.has(argv[1])) return argv[2];
  return argv.map(quoteWord).join(' ');
}

function quoteWord(word: string): string {
  return PLAIN_WORD.test(word) ? word : singleQuoted(word);
}

/** `word` for a shell to read exactly as it is, in a command line quail writes for one or for the owner to paste. */
export function singleQuoted(word: string): string {
  return `'${word.replaceAll("'", "'\\''")}'`;
}

/**
 * The repair's name when a value stands for "I left this out": null, or "" (or only whitespace) where the argument
 * isn't free text: a number, a flag, or one of a list of words (`choice`). Models that fill in every parameter of a
 * tool send these for the ones they don't use. parseArgs drops such a value only for an argument that may be left out
 * (an optional one, or one with a default) whose schema rejects it, so the tool's default applies: read as a value,
 * `timeout_sec: ""` became 0 (as `Number(" ")` does) and stopped the command at once. "" stays a real value for a
 * string argument (`new_string: ""`).
 */
function blankRepair(v: unknown, type: string | undefined, choice: boolean): string | undefined {
  if (v === null) return 'null→omitted';
  const freeText = type === undefined || (type === 'string' && !choice);
  if (typeof v === 'string' && v.trim() === '' && !freeText) return '""→omitted';
  return undefined;
}

/** Whether an argument takes one of a list of words, as a forecast's `part` does. */
const isChoice = (field: z.ZodType) => Array.isArray((z.toJSONSchema(field) as { enum?: unknown[] }).enum);

/**
 * An optional number as the call meant it: 0 or less counts as left out. Models that fill in every parameter of a
 * tool send 0 or -1 for the ones they don't use, and read as a value that stopped a command at once or lost a plan
 * (#318, #319). Only for an argument where 0 can't be meant: a limit, a timeout, or an id or step counted from 1.
 */
export function givenNumber(n: number | undefined): number | undefined {
  return n !== undefined && n > 0 ? n : undefined;
}

/** Reads a number sent as text. A blank one comes back unchanged for zod to reject: Number("") is 0. */
function numberFromString(v: string): number | string {
  return v.trim() === '' ? v : Number(v);
}

/**
 * The repair's name when a number of 0 or less stands for "I left this out", as givenNumber reads it: in an argument
 * whose schema starts above 0 (a forecast's days, a search's radius), refusing it cost the model a step (#517). Only
 * in quail's own tools: what an MCP server means by its minimum isn't known, so there the model is told instead.
 */
function zeroRepair(t: ToolDef, field: z.ZodType, v: unknown, type: string | undefined): string | undefined {
  if (type !== 'number' || !builtinTool(t.name)) return undefined;
  // Where 0 is accepted the tool judges it, and a refused -2.5 is a wrong number, not a filler (a flag id).
  if (field.safeParse(0).success) return undefined;
  const n = typeof v === 'string' ? numberFromString(v) : v;
  return typeof n === 'number' && n <= 0 ? '0→omitted' : undefined;
}

/** One argument's JSON schema, as far as its type goes. */
interface ArgSchema {
  type?: string | string[];
  anyOf?: ArgSchema[];
  oneOf?: ArgSchema[];
}

/** Every type an argument may have, choices inside choices included; undefined for one the schema doesn't name. */
function possibleTypes(schema: ArgSchema): (string | undefined)[] {
  if (schema.type !== undefined) return [schema.type].flat();
  return (schema.anyOf ?? schema.oneOf)?.flatMap(possibleTypes) ?? [undefined];
}

/**
 * The type to read an argument as when it was sent as text: the only one it has besides null (FastMCP writes
 * Optional[int] as `anyOf: [integer, null]`), with an integer read as a number. Undefined when there are several, or
 * one the schema doesn't name: the text may be meant as it is, so it stays text.
 */
function typeToRead(field: z.ZodType): string | undefined {
  const types = possibleTypes(z.toJSONSchema(field) as ArgSchema).map((t) => (t === 'integer' ? 'number' : t));
  const besidesNull = new Set(types.filter((t) => t !== 'null'));
  return besidesNull.size === 1 ? [...besidesNull][0] : undefined;
}

function isNonEmptyStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string');
}

/** What quail's tools and MCP servers' call an argument that holds a shell command. */
const COMMAND_ARGUMENTS = ['command', 'commands', 'cmd', 'script', 'shell', 'code', 'bash_command'];

/**
 * Whether a tool's arguments are or hold a command, also one in an object among them (`input.cmd`). `seen` is what was
 * looked at already: a server's schema can refer to itself.
 */
function takesCommand(schema: unknown, seen = new Set<unknown>()): boolean {
  if (seen.has(schema)) return false;
  seen.add(schema);
  const within = (inner: unknown) => takesCommand(inner, seen);
  if (schema instanceof z.ZodArray) return within(schema.element);
  if (schema instanceof z.ZodRecord) return within(schema.valueType);
  if (schema instanceof z.ZodUnion) return schema.options.some(within);
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable) return within(schema.unwrap());
  if (schema instanceof z.ZodDefault || schema instanceof z.ZodLazy) return within(schema.unwrap());
  if (!(schema instanceof z.ZodObject)) return false;
  const parts = [...Object.values(schema.shape), schema.def.catchall];
  return COMMAND_ARGUMENTS.some((name) => name in schema.shape) || parts.some(within);
}

/**
 * Validate arguments, coercing the usual small-model mistakes: numbers and booleans sent as strings (see typeToRead
 * and boolFromString), arrays or objects sent as a JSON string, a run_command argv array (see argvToCommand), and an
 * argument that may be left out filled with null or "" instead (see blankRepair).
 * Values that can't be read are left for zod to reject.
 * Other harnesses' argument names are renamed first (see renameAliases), since a schema can accept a missing
 * required field, as edit_file's does, and then the first parse would pass.
 * `repairs` lists what was repaired (`file_path→path`, `command array`); it is left out when nothing was.
 * `doubt` is the one about the call `raw` comes from, when that is more than `raw` itself. Arguments that can be read
 * in two ways are refused, for a tool that takes a command at the least doubt.
 */
export function parseArgs(
  t: ToolDef,
  raw: unknown,
  doubt: Doubt | undefined = doubtIn(raw),
): { ok: true; args: Record<string, unknown>; repairs?: string[] } | { ok: false; error: string } {
  const written = typeof raw === 'string' ? readArguments(raw) : ((raw ?? {}) as Record<string, unknown>);
  if (!written) return { ok: false, error: unreadableArguments(t, raw as string) };
  const shape = t.schema.shape as Record<string, z.ZodType>;
  const required = requiredArguments(t);
  const inner = innerArguments(written, shape);
  const unsure = [doubtIn(written), doubtIn(inner)].reduce(strongerDoubt, doubt);
  if (unsure && (unsure.anywhere || takesCommand(t.schema))) return { ok: false, error: doubtfulArguments(t, unsure) };
  const repairs: string[] = inner ? ['arguments in arguments'] : [];
  const named = renameAliases(inner ?? written, shape, required, repairs);
  const first = t.schema.safeParse(named);
  if (first.success) return okArgs(first.data as Record<string, unknown>, repairs);

  const coerced: Record<string, unknown> = { ...named };
  for (const [k, v] of Object.entries(coerced)) {
    const field = shape[k];
    if (!field) continue;
    const type = typeToRead(field);
    const omitted = blankRepair(v, type, isChoice(field)) ?? zeroRepair(t, field, v, type);
    // One with a default is told to the model as required, and still may be left out.
    const canBeOmitted = !required.has(k) || field.safeParse(undefined).success;
    if (omitted && canBeOmitted && !field.safeParse(v).success) {
      delete coerced[k];
      if (!repairs.includes(omitted)) repairs.push(omitted);
      continue;
    }
    if (k === 'command' && type === 'string' && isNonEmptyStringArray(v)) {
      coerced[k] = argvToCommand(v);
      repairs.push('command array');
      continue;
    }
    if (typeof v !== 'string') continue;
    if (type === 'number') coerced[k] = numberFromString(v);
    else if (type === 'boolean') coerced[k] = boolFromString(v);
    else if (type === 'array' || type === 'object') coerced[k] = jsonFromString(v, type);
  }
  const second = t.schema.safeParse(coerced);
  if (second.success) return okArgs(second.data as Record<string, unknown>, repairs);
  const issues = second.error.issues.map((i) => `- ${i.path.join('.') || 'arguments'}: ${i.message}`).join('\n');
  return {
    ok: false,
    error: `Invalid arguments for ${t.name} — nothing was run.\n${issues}\nExpected: ${signature(t)}\nCall it again with corrected arguments.`,
  };
}

/**
 * The arguments in `{"arguments": {…}}`, a layer some models put around them. Not for a tool that takes an argument of
 * that name, or that declares none, and not when anything stands beside it.
 */
function innerArguments(
  written: Record<string, unknown>,
  shape: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const [key, ...others] = Object.keys(written);
  if (others.length || !ARGUMENT_KEYS.includes(key) || key in shape || !Object.keys(shape).length) return;
  const inner = written[key];
  if (typeof inner === 'string') return readArguments(inner);
  return inner && typeof inner === 'object' && !Array.isArray(inner) ? (inner as Record<string, unknown>) : undefined;
}

/** How much of unreadable arguments the model is shown again: enough to see the slip, not a whole file. */
const UNREADABLE_SHOWN = 1500;

/**
 * What the model is told about arguments quail can't read: what is wrong with them, and its own text, since the
 * conversation keeps the call with empty arguments (a server refuses invalid JSON there).
 */
export function unreadableArguments(t: ToolDef, raw: string): string {
  const doubt = doubtAbout(raw);
  if (doubt) return doubtfulArguments(t, { ...doubt, text: raw });
  let problem = 'are not a JSON object';
  try {
    JSON.parse(raw);
  } catch (e) {
    problem = `are not valid JSON (${(e as Error).message})`;
  }
  return [
    `The arguments of this ${t.name} call ${problem}. Nothing was run. You sent:`,
    truncate(raw, UNREADABLE_SHOWN),
    `Expected: ${signature(t)}`,
    SEND_AGAIN,
  ].join('\n');
}

const SEND_AGAIN =
  'Send the call again with its arguments as one JSON object. In a string, write a backslash as \\\\, a double quote as \\" and a line break as \\n.';

/** What the model is told about arguments whose backslashes leave open what they say (see Doubt). */
function doubtfulArguments(t: ToolDef, doubt: Doubt): string {
  const escapes = doubt.escapes.join(', ');
  return [
    `The arguments of this ${t.name} call can be read in two ways: ${escapes} may be an escape or a backslash that belongs to the text. Nothing was run. You sent:`,
    truncate(doubt.text, UNREADABLE_SHOWN),
    `Expected: ${signature(t)}`,
    `${SEND_AGAIN} An apostrophe needs no backslash.`,
  ].join('\n');
}

const requiredArguments = (t: ToolDef) => new Set((z.toJSONSchema(t.schema) as { required?: string[] }).required ?? []);

/**
 * A saved call's arguments as the tool was given them when it ran, renamed and repaired as parseArgs does, and, when
 * the tool repairs its own (fixArgs), as that left them too. When the tool no longer takes them, they are only
 * renamed: whoever judges the call still sees what it named.
 */
export function savedArgs(t: ToolDef, args: Record<string, unknown>): Record<string, unknown>[] {
  const parsed = parseArgs(t, args);
  if (!parsed.ok) return [renameAliases(args, t.schema.shape, requiredArguments(t))];
  const fixed = t.fixArgs ? t.fixArgs(parsed.args as never) : parsed.args;
  return fixed === parsed.args ? [parsed.args] : [parsed.args, fixed];
}

/** A successful parse; `repairs` is attached only when there is one, so a clean call's result stays as it was. */
function okArgs(args: Record<string, unknown>, repairs: string[]) {
  return repairs.length ? { ok: true as const, args, repairs } : { ok: true as const, args };
}

/** One-line parameter summary from a tool's schema: name(path: string, offset?: integer, …). */
export function signature(t: ToolDef): string {
  const js = z.toJSONSchema(t.schema) as {
    properties?: Record<string, ArgSchema & { enum?: unknown[] }>;
    required?: string[];
  };
  const req = new Set(js.required ?? []);
  const params = Object.entries(js.properties ?? {}).map(([k, v]) => {
    const type = v.enum
      ? v.enum.map((e) => JSON.stringify(e)).join('|')
      : possibleTypes(v).filter(Boolean).join('|') || 'any';
    return `${k}${req.has(k) ? '' : '?'}: ${type}`;
  });
  return `${t.name}(${params.join(', ')})`;
}

/** `s` shortened to about `max` characters: its start and its end, with a note of how much was left out between. */
export function truncate(s: string, max = 12000): string {
  if (s.length <= max) return s;
  // Cut between characters: half an emoji at either cut would go into the conversation as it is (#195).
  const head = headText(s, Math.floor(max * 0.6));
  const tail = tailText(s, Math.floor(max * 0.35));
  return `${head}\n\n… [${s.length - head.length - tail.length} characters omitted] …\n\n${tail}`;
}
