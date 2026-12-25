import { writeFileSync } from 'node:fs';
import { type CustomCommand, expandCommand, loadCommands, parseSlash } from '../custom/commands';
import { ownHelpRows } from '../custom/owncommands';
import { skillMessage, skillSlashName, slashSkills, waitingSkillNotice } from '../custom/skillcommand';
import { loadSkills, type Skill, scanSkills } from '../custom/skills';
import { BUILTIN_COMMANDS, type CommandHandler, type CommandHost } from '../interaction/slash';
import { mcpPromptCommands } from '../mcp';
import { expandPromptCommand, type PromptCommand } from '../mcp/prompts';
import { flushCapture } from '../memory/capture';
import { resolvePath } from '../pathutil';
import { sessionContext } from '../telemetry/contextbreakdown';
import { tildify } from '../util/format';
import { saveFailure } from '../util/savefailure';
import { copyToClipboard } from './clipboard';
import type { SelectItem } from './components';
import type { ConflictChoice, ConflictOption } from './conflict';
import { renderDiff } from './diffview';
import type { Followup } from './followups';
import { browserDeps, ModelBrowser } from './modelbrowser';
import { listEntries } from './modelpicker';
import type { SlashCommand, SlashContext, SlashHost } from './slash/context';
import { canStop } from './turn';

export {
  type EditPrompt,
  onOff,
  type Picker,
  type SlashCommand,
  type SlashContext,
  type SlashHost,
} from './slash/context';

/** How many times an edit box has been opened; each opening gets its own number (EditPrompt.id). */
let editBoxes = 0;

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
  const settle = () => {
    onBlock();
    const w = waiters;
    waiters = [];
    for (const f of w) f();
  };
  const afterChoice = () => new Promise<void>((r) => waiters.push(r));
  let session = h.s;
  const host: CommandHost = {
    session: () => session,
    // `h` is the App as it was when the command was typed; `isBusy` is asked now, and holds while quail is leaving too.
    busy: () => h.busy || h.isBusy() || h.abortRef.current !== null,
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
          preview: p.patch !== undefined ? renderDiff(p.patch, 100_000, session.cwd) : (p.body ?? ''),
          options: p.choices as ConflictOption[],
          onChoose: (c: ConflictChoice) => {
            resolve(c);
            return afterChoice();
          },
        });
      }),
    prepare: (text, o) => h.prepareSend(text, o),
    compose: (p) =>
      new Promise((resolve) => {
        settle();
        h.setEditing({
          id: ++editBoxes,
          ...p,
          onDone: (text) => {
            resolve(text);
            return afterChoice();
          },
        });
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
    replaceSession: (next) => {
      session = next;
      h.switchSession(next);
    },
    clearConversation: () => {
      // What was said so far is captured now, under the conversation it belongs to, rather than lost with it.
      void flushCapture(session.id).catch(() => {});
      session.clear();
    },
    resetTranscript: async (how = 'replay') => {
      h.clearScreen();
      if (how === 'blank') return h.clear();
      h.reset();
      // Ink needs a frame between the reset and the replay, or the old transcript is drawn again.
      await new Promise<void>((r) =>
        setTimeout(() => {
          h.replay(session);
          r();
        }, 0),
      );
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
    copy: (text, done) => {
      if (copyToClipboard(text)) h.notice(done, 'ok');
      else h.notice('Clipboard unavailable', 'error');
    },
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
        const result = await run(stop.signal);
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

/** One wrapper per neutral handler, so commands that share a handler (/resume and /sessions) share a `run`. */
const wrappers = new Map<CommandHandler, SlashCommand['run']>();
function inkRun(handler: CommandHandler): SlashCommand['run'] {
  let run = wrappers.get(handler);
  if (!run) {
    run = async (ctx: SlashContext) => {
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
    wrappers.set(handler, run);
  }
  return run;
}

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
  const { s, busy, notice } = host;

  const command = findCommand(cmd);
  const customCmd = loadCommands(s.cwd).find((c) => c.name === cmd.toLowerCase());
  // A built-in name or alias wins over a custom command file of the same name (quit.md can't replace /quit).
  if (customCmd && !command) {
    const { text, pins, notice: leftOut, read } = await host.ready(line, () => expandCommand(customCmd, args, s.cwd));
    // On the conversation the text goes to: /resume may have put another here while the shell part ran.
    if (read) host.current().egress.note(read);
    if (leftOut) notice(leftOut, 'warn');
    const run = { text, display: line, typed: line, label: line, ...pins };
    sendOrQueue(run, host);
    return;
  }
  const skill = slashSkill(cmd, s.cwd);
  if (skill) {
    const run = { text: skillMessage(skill, args), display: line, typed: line, label: line };
    sendOrQueue(run, host);
    return;
  }
  // A prompt's name has a colon in it, so no built-in has one.
  const prompt = command ? undefined : await host.ready(line, () => expandPromptCommand(line, mcpPromptCommands()));
  if (prompt) {
    if ('error' in prompt) {
      notice(prompt.error, 'warn');
      return;
    }
    const run = { text: prompt.text, display: line, typed: line, label: line };
    sendOrQueue(run, host);
    return;
  }

  if (busy && command?.waitsForIdle) {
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

/** Sends what a command became, or queues it behind what quail is doing by now. */
function sendOrQueue(run: Followup, host: SlashHost): void {
  if (host.isBusy()) host.enqueue(run);
  else void host.runTurn(run.text, run);
}

/** The skill a typed word runs, unless a built-in or custom command takes its name. */
function slashSkill(cmd: string, cwd: string): Skill | undefined {
  const word = cmd.toLowerCase();
  return slashSkills(loadSkills(cwd), loadCommands(cwd)).find((k) => skillSlashName(k) === word);
}
