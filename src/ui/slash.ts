import { writeFileSync } from 'node:fs';
import type { Session } from '../agent/session';
import {
  type CustomCommand,
  type Expansion,
  expandCommand,
  hasShellPart,
  loadCommands,
  parseSlash,
} from '../custom/commands';
import { ownHelpRows } from '../custom/owncommands';
import { skillMessage, skillSlashName, slashSkills, waitingSkillNotice } from '../custom/skillcommand';
import { loadSkills, type Skill, scanSkills } from '../custom/skills';
import { editRefusal } from '../interaction/input';
import { savedAs } from '../interaction/lifecycle';
import { BUILTIN_COMMANDS, type CommandHandler, type CommandHost } from '../interaction/slash';
import { mcpPromptCommands } from '../mcp';
import { expandPromptCommand, type PromptCommand, promptCommandNamed } from '../mcp/prompts';
import { flushCapture } from '../memory/capture';
import { tuneView } from '../models/tune';
import { resolvePath } from '../pathutil';
import { sessionContext } from '../telemetry/contextbreakdown';
import { tildify } from '../util/format';
import { saveFailure } from '../util/savefailure';
import { writtenOut } from '../util/text';
import { unlessStopped } from '../util/unlessstopped';
import { copyToClipboard } from './clipboard';
import type { SelectItem } from './components';
import { renderDiff } from './diffview';
import { loadFlowchartsFor } from './flowchart';
import type { Followup } from './followups';
import { browserDeps, ModelBrowser } from './modelbrowser';
import { listEntries } from './modelpicker';
import type { EditPrompt, SlashCommand, SlashContext, SlashHost } from './slash/context';
import { canStop } from './turn';

export {
  type EditPrompt,
  onOff,
  type Picker,
  type SlashCommand,
  type SlashContext,
  type SlashHost,
  type TuneOpening,
} from './slash/context';

/** What /copy says when the terminal has no clipboard to put the answer on. */
const NOT_COPIED = 'Nothing was copied: the clipboard is unavailable. /export saves the conversation to a file.';

/** How many times an edit box has been opened; each opening gets its own number (EditPrompt.id). */
let editBoxes = 0;

/** An edit box to open, with its number. */
export const newEditBox = (box: Omit<EditPrompt, 'id'>): EditPrompt => ({ id: ++editBoxes, ...box });

/** Draws the transcript again from the conversation as it is now. */
export async function redrawTranscript(h: Pick<SlashHost, 'clearScreen' | 'reset' | 'replay'>, s: Session) {
  await loadFlowchartsFor(s.conversation.view.messages.map((m) => m.content));
  h.clearScreen();
  h.reset();
  // Ink needs a frame between the reset and the replay, or the old transcript is drawn again.
  await new Promise<void>((r) =>
    setTimeout(() => {
      h.replay(s);
      r();
    }, 0),
  );
}

/**
 * The Ink app as a CommandHost, for one command run. A pick or a confirm opens the App's picker or conflict dialog
 * and resolves with the choice; the dialog's callback then waits until the command next asks something or ends
 * (`settle`), so whoever awaits the callback sees what the choice led to, as when the commands called back directly.
 * `onBlock` hears each time the command stops to ask (and when it ends): the App's runSlash returns then rather than
 * waiting for the owner, as it did when the commands set a dialog and returned.
 */
export function commandHostFor(
  h: SlashHost,
  onBlock: () => void = () => {},
): { host: CommandHost; settle: () => void } {
  let waiters: (() => void)[] = [];
  /** Gives up the place of the message this command got ready. Nothing starts before that message until then. */
  let giveUp: (() => void) | undefined;
  const settle = () => {
    giveUp?.();
    giveUp = undefined;
    onBlock();
    const w = waiters;
    waiters = [];
    for (const f of w) f();
  };
  const afterChoice = () => new Promise<void>((r) => waiters.push(r));
  let session = h.s;
  const host: CommandHost = {
    atThisMachine: true,
    barePaths: true,
    session: () => session,
    busy: () => (giveUp ? h.isWorking() : h.busy()),
    commands: () => h.commands,
    say: (md) => h.md(md),
    notice: (text, tone) => h.notice(text, tone),
    pick: (p) =>
      new Promise((resolve) => {
        settle();
        h.setPicker({
          title: p.title,
          items: p.items as SelectItem<string>[],
          onSelect: (v) => {
            resolve(v);
            return afterChoice();
          },
        });
      }),
    confirm: (p) =>
      new Promise((resolve) => {
        settle();
        h.setConflict({
          title: p.title,
          ...(p.patch === undefined
            ? { preview: writtenOut(p.body ?? '', { prose: true }) }
            : { preview: renderDiff(p.patch, 100_000, session.cwd), isDiff: true }),
          options: p.choices,
          onChoose: (c) => {
            resolve(c);
            return afterChoice();
          },
        });
      }),
    prepare: async (text, o) => {
      const ready = await h.prepareSend(text, o);
      if ('send' in ready) giveUp = ready.giveUp;
      return ready;
    },
    compose: (p) =>
      new Promise((resolve) => {
        settle();
        h.setEditing(
          newEditBox({
            ...p,
            keys: 'enter sends it in place of the old one · esc leaves it as it was',
            refusal: editRefusal,
            onDone: (text) => {
              resolve(text);
              return afterChoice();
            },
          }),
        );
      }),
    open: (surface, arg) => {
      if (surface === 'settings') h.openSettings();
      else if (surface === 'connect') h.setConnect({ provider: arg ?? 'openrouter' });
      else if (surface === 'output') h.showLastOutput();
    },
    browseModels: ({ local, others, select }) => {
      const deps = browserDeps(session.config, { select, notice: (m) => h.notice(m.text, m.tone) });
      h.openModelBrowser(new ModelBrowser(listEntries(local, others as SelectItem<string>[], session.model), deps));
    },
    showContext: () => h.openContext(sessionContext(session)),
    // Read first, so that the panel comes up whole: quail's llama-server is asked what it runs the model with.
    showTune: async () => {
      const { config, model, mode } = session;
      h.openTune({ config, mode, view: await tuneView(config, model, mode) });
    },
    replaceSession: (next) => {
      // The conversation that is left (/resume, /fork) is captured now, as for /clear: nothing else here would wait for
      // it. The same one in another mode goes on, and so does its wait.
      if (savedAs(next) !== savedAs(session)) void flushCapture(session.id).catch(() => {});
      session = next;
      h.switchSession(next);
    },
    clearConversation: () => {
      // What was said so far is captured now, under the conversation it belongs to, rather than lost with it.
      void flushCapture(session.id).catch(() => {});
      session.clear();
    },
    resetTranscript: async (how = 'replay') => {
      if (how === 'replay') return redrawTranscript(h, session);
      h.clearScreen();
      h.clear();
    },
    refresh: () => h.rerender(),
    submit: async (text, opts) => {
      if (!opts?.images?.length) return h.submitMessage(text);
      // Images go through the same checks as a typed message's, so a model that can't see them never gets them.
      const ready = await h.prepareSend(text, { images: opts.images, own: true });
      if ('refused' in ready) h.notice(ready.refused, 'warn');
      else ready.send();
    },
    setAuto: (on) => {
      if (on !== session.auto) h.toggleAuto();
    },
    setPlanMode: (on) => h.setPlanMode(on),
    copy: (text, done) => (copyToClipboard(text) ? h.notice(done, 'ok') : h.notice(NOT_COPIED, 'error')),
    // The type is for a browser's download; a file on disk is named by its path alone.
    save: (name, text) => {
      // `~/notes.md` and `notes.md` mean what they would in the shell: under HOME, or in the session's folder.
      const file = resolvePath(session.cwd, name);
      try {
        writeFileSync(file, text);
        session.history.noteExport(file);
        h.notice(`Saved ${tildify(file)}`, 'ok');
      } catch (e) {
        h.notice(saveFailure(file, e), 'error');
      }
    },
    diff: (patch) => h.push({ kind: 'md', first: true, rendered: renderDiff(patch, 400, session.cwd) }),
    working: async (phase, run, next) => {
      const stop = new AbortController();
      h.abortRef.current = stop;
      h.setBusy(true);
      h.setPhase(phase);
      let after = () => {};
      try {
        const result = await run(stop.signal, (words) => h.setPhase(phase, words));
        after = () => next?.(result);
        return result;
      } finally {
        if (h.abortRef.current === stop) h.abortRef.current = null;
        h.setBusy(false);
        after();
        // A turn started just now takes the next one off the queue itself, when it ends.
        if (h.abortRef.current === null) h.drainQueue();
      }
    },
    leave: () => h.requestExit(),
    tty: h.stdout,
    ...(h.showViewer ? { showViewer: h.showViewer } : {}),
  };
  return { host, settle };
}

/** A neutral handler as a command of this app: run against the Ink host, and done for its caller once it asks. */
const inkRun =
  (handler: CommandHandler): SlashCommand['run'] =>
  async (ctx: SlashContext) => {
    let blocked = () => {};
    const asked = new Promise<void>((r) => {
      blocked = r;
    });
    const { host, settle } = commandHostFor(ctx, () => blocked());
    const done = Promise.resolve(handler({ host, cmd: ctx.cmd, args: ctx.args, arg: ctx.arg, rest: ctx.rest }));
    // Past the first question the command carries on without a caller to report to: an error becomes a notice.
    const finished = done.finally(settle);
    await Promise.race([finished, asked]);
    finished.catch((e: Error) => ctx.notice(e.message, 'error'));
  };

/** The built-in commands, in the order /help lists them: the catalogue's metadata paired with each handler. */
export const SLASH_COMMANDS: SlashCommand[] = BUILTIN_COMMANDS.map(({ descriptor: d, run }) => ({
  name: d.name,
  help: d.help,
  ...(d.aliases.length ? { aliases: [...d.aliases] } : {}),
  ...(d.waitsForIdle ? { waitsForIdle: true } : {}),
  run: inkRun(run),
}));

/** The built-in commands' names and help lines, in /help order. */
export const BUILTIN: [string, string][] = SLASH_COMMANDS.map((c) => [c.name, c.help]);

/** The built-in command a typed word runs (by its name or an alias, case as typed), if any. */
export function findCommand(cmd: string): SlashCommand | undefined {
  return SLASH_COMMANDS.find((c) => c.name === cmd || c.aliases?.includes(cmd));
}

/**
 * Every command /help and the completer list: the built-ins, then each custom command that doesn't shadow one, then
 * each skill that neither a built-in nor a custom command hides, marked `(skill)`, then the MCP servers' prompts,
 * marked `(mcp)` (their `/<server>:<prompt>` names can't clash with the others).
 */
export function helpList(
  custom: CustomCommand[],
  skills: Skill[] = [],
  prompts: PromptCommand[] = [],
): [string, string][] {
  return [...BUILTIN, ...ownHelpRows(custom, skills, prompts)];
}

/**
 * Run a typed slash command. A custom command (a Markdown prompt) is read again from disk so it runs as it is now,
 * since its trust is checked against that text, and becomes a turn (queued while busy). A skill no built-in or custom
 * command hides does the same: its SKILL.md is read again and sent with the arguments. An MCP prompt
 * (`/<server>:<prompt>`) is fetched from its server and sent the same way; a usage or server error is a notice
 * instead. A built-in that would change things under a running turn waits; an unknown word says so.
 */
export async function runSlash(line: string, host: SlashHost): Promise<void> {
  const { cmd, args } = parseSlash(line);
  // Keyword commands compare a trimmed word; free text (custom commands, /rename) gets `args` as typed.
  const arg = args.trim();
  const rest = arg ? arg.split(/\s+/) : [];
  const { s, notice } = host;

  const command = findCommand(cmd);
  const typed = { display: line, typed: line, typedLine: line, picked: host.picked };
  const customCmd = loadCommands(s.cwd).find((c) => c.name === cmd.toLowerCase());
  // A built-in name or alias wins over a custom command file of the same name (quit.md can't replace /quit).
  if (customCmd && !command) {
    // What a project may not have (its shell, its model) is left out of what expandCommand gives, never read here.
    const work = (signal?: AbortSignal) => expandCommand(customCmd, args, s.cwd, signal);
    if (hasShellPart(customCmd)) return write(host, typed, work);
    return send(host, written(host, typed, await work()));
  }
  const skill = slashSkill(cmd, s.cwd);
  if (skill) return send(host, { ...typed, text: skillMessage(skill, args) });
  // A prompt's name has a colon in it, so no built-in has one.
  const prompt = command ? undefined : promptCommandNamed(cmd, mcpPromptCommands());
  if (prompt) return write(host, typed, (signal) => expandPromptCommand(prompt, args, signal));

  if (host.busy() && command?.waitsForIdle) {
    const how = canStop(host.phase) ? ' — press esc to interrupt first' : '';
    notice(`${cmd} has to wait until quail is done${how}`, 'warn');
    return;
  }
  if (!command) {
    notice(waitingSkillNotice(cmd, scanSkills(s.cwd).waiting, s.cwd) ?? `Unknown command ${cmd} — try /help`, 'warn');
    return;
  }
  await command.run({ ...host, cmd, args, arg, rest });
}

/** Runs a command's message as a turn, after whatever runs now. */
function send(host: SlashHost, f: Followup): void {
  if (host.busy()) host.enqueue(f);
  else void host.runTurn(f.text, f);
}

/** The follow-up a command wrote. Says what was left out of it, and notes what its shell part read that is secret. */
function written(host: SlashHost, typed: Omit<Followup, 'text'>, { text, pins, notice, read }: Expansion): Followup {
  if (read) host.current().egress.note(read);
  if (notice) host.notice(notice, 'warn');
  return { ...typed, text, ...pins };
}

/**
 * Writes the message of a command that takes a moment, and runs it in the place the command was typed (Followup): until
 * then the command is on screen, Esc takes it back, and what is typed meanwhile waits behind it. One that fails gives
 * its place up.
 */
async function write(
  host: SlashHost,
  typed: Omit<Followup, 'text'>,
  work: (signal: AbortSignal) => Promise<Expansion | { error: string }>,
): Promise<void> {
  const stop = new AbortController();
  const place: Followup = { ...typed, text: '', readying: { waitsFor: 'command', stop } };
  host.enqueue(place);
  const made = await unlessStopped(stop.signal, () => work(stop.signal)).catch((e: Error) => ({ error: e.message }));
  // Taken back to edit, or quail is leaving, which says that it was not sent.
  if (!made || stop.signal.aborted) return;
  if ('error' in made) host.notice(made.error, 'warn');
  host.settle(place, 'error' in made ? undefined : written(host, typed, made));
}

/** The skill a typed word runs, unless a built-in or custom command takes its name. */
function slashSkill(cmd: string, cwd: string): Skill | undefined {
  const word = cmd.toLowerCase();
  return slashSkills(loadSkills(cwd), loadCommands(cwd)).find((k) => skillSlashName(k) === word);
}
