/** Commands about the session as a whole: switching mode, /resume, /copy, /export, /memory, /todos and /config. */
import { advice } from '../../advice';
import { titleFrom } from '../../agent/revise';
import { namedAsRan } from '../../agent/storedcall';
import { ensureConfigFile, isProjectMode } from '../../config';
import { runMemoryCommand } from '../../memory/commands';
import { commandsDir, configPath, personaPath } from '../../paths';
import * as store from '../../store/db';
import { searchProvider } from '../../tools/web';
import { ago, tildify } from '../../util/format';
import { literalMarkdown } from '../../util/literalmarkdown';
import { pickCopy } from '../copy';
import { resumeSession, savedAs, switchMode, waitingNotice } from '../lifecycle';
import { caughtUp } from '../revise';
import { answerFile, conversationFile, type ShareFormat, shareFileName } from '../share';
import { replyShown } from '../strip';
import { type CommandContext, stillIdle } from './host';

/** What each switch says once it is done; `model` is the " Model → x." part, empty when the model stayed. */
const SWITCHED: Record<'code' | 'work' | 'chat', (model: string) => string> = {
  code: (model) =>
    `Code mode: quail can now edit files and run commands in this folder.${model} Type /chat to go back.`,
  work: (model) =>
    `Work mode: quail can now edit documents and run commands in this folder.${model} Type /chat to go back.`,
  chat: (model) =>
    `Chat mode: the personal assistant, with no file edits or commands.${model} Type /code or /work to go back.`,
};

/** /code, /work and /chat: carry on this conversation in that mode, with its prompt, tools and default model. */
export function cmdSwitchMode(ctx: CommandContext) {
  const { host, cmd } = ctx;
  const s = host.session();
  const notice = host.notice;
  const mode = cmd === '/code' ? 'code' : cmd === '/work' ? 'work' : 'chat';
  if (s.mode === mode) return notice(`Already in ${mode} mode`, 'info');
  const next = switchMode(s, mode);
  host.replaceSession(next);
  const model = next.model === s.model ? '' : ` Model → ${next.model}.`;
  // Auto mode carries over; plan mode exists only in code mode, so say when the switch turned it off.
  const plan = s.planMode && !next.planMode ? ' Plan mode is off.' : '';
  notice(`${SWITCHED[mode](model)}${plan}`, 'ok');
  host.refresh();
}

/** A saved conversation as the terminal's lists name it: its title, then its mode, its last activity and its folder. */
export const sessionWords = (x: store.SessionRow): { label: string; hint: string } => ({
  label: x.title ?? '(untitled)',
  hint: `${x.mode} · ${ago(x.updated)} · ${tildify(x.cwd)}`,
});

export async function cmdResume(ctx: CommandContext) {
  const { host, cmd, arg } = ctx;
  const s = host.session();
  const notice = host.notice;
  store.repairTitles(titleFrom);
  const load = async (id: string) => {
    let row: ReturnType<typeof store.loadSession>;
    try {
      row = store.loadSession(id);
    } catch (e) {
      if (!(e instanceof store.DamagedSession)) throw e;
      // Its saved messages cannot be read: say so and stay in this conversation, which nothing has touched yet.
      return notice(e.message, 'error');
    }
    if (!row) return notice('Session not found', 'error');
    const next = resumeSession(s, row);
    host.replaceSession(next);
    await host.resetTranscript();
    notice(`Resumed “${next.title ?? 'session'}”`, 'ok');
    const waiting = waitingNotice(next);
    if (waiting) notice(waiting, 'info');
  };
  // The id says which one, whatever the list would hold: it has the newest of this mode alone.
  if (cmd === '/resume' && arg) return load(arg);
  const sessions = store.describeSessions(
    (cmd === '/sessions' && arg ? await store.searchSessions(arg, 20) : store.listSessions(s.mode, 20)).filter(
      (x) => x.id !== savedAs(s),
    ),
  );
  if (!sessions.length) return notice(arg ? `No sessions mention “${arg}”` : 'No earlier sessions', 'info');
  // The search took a moment, and choosing takes the owner another: a turn begun in either keeps its conversation.
  if (!stillIdle(ctx)) return;
  const id = await host.pick({
    title: arg ? `Sessions mentioning “${arg}”` : 'Resume a session',
    items: sessions.map((x) => ({ ...sessionWords(x), value: x.id, detail: store.lineUnder(x) })),
  });
  if (id !== undefined && stillIdle(ctx)) await load(id);
}

export function cmdCopy(ctx: CommandContext) {
  const { host, arg } = ctx;
  const s = host.session();
  const notice = host.notice;
  // The newest answer with words of its own: a reply stopped before its first word holds only quail's note.
  const last = s.conversation.view.messages.findLast(
    (m) => m.role === 'assistant' && replyShown(m.content).text.trim(),
  );
  if (!last) return notice('Nothing to copy yet', 'info');
  if (arg === 'html') {
    // Only the answer's words: the tool calls it made are not part of what the owner is passing on.
    const page = answerFile(last.content, s, 'html').text;
    return host.copy(page, `Copied answer as HTML (${page.length.toLocaleString()} chars)`);
  }
  const pick = pickCopy(replyShown(last.content).text, arg);
  if (pick.kind === 'info') return notice(pick.text, 'info');
  if (pick.kind === 'usage') return notice(pick.text, 'warn');
  if (pick.kind === 'list') {
    host.say(pick.md);
    return;
  }
  const { text, what } = pick;
  host.copy(text, `Copied ${what} (${text.length.toLocaleString()} chars)`);
}

/**
 * What `/export` was asked for. A first word of `html` or `markdown` (or `md`) names the format and the rest is the
 * path; with no such word a path ending in .html asks for HTML and anything else is Markdown, as before. An HTML
 * export always gets an HTML extension, so the file opens in a browser wherever it is saved or downloaded.
 */
export function exportTarget(args: string, now = new Date()): { format: ShareFormat; name: string } {
  const typed = args.trim();
  const word = typed.match(/^(html|markdown|md)(?:\s+|$)/i)?.[1].toLowerCase();
  const path = word ? typed.replace(/^\S+\s*/, '') : typed;
  const format: ShareFormat = word
    ? word === 'html'
      ? 'html'
      : 'markdown'
    : /\.html?$/i.test(path)
      ? 'html'
      : 'markdown';
  if (!path) return { format, name: shareFileName(format, now) };
  // A folder (`out/`) gets the default name inside it, where adding an extension would make the hidden `out/.html`.
  if (path.endsWith('/')) return { format, name: `${path}${shareFileName(format, now)}` };
  return { format, name: format === 'html' && !/\.html?$/i.test(path) ? `${path}.html` : path };
}

export async function cmdExport(ctx: CommandContext) {
  const { host, args } = ctx;
  const news = await caughtUp(host);
  if (news) host.notice(news, 'info');
  const s = host.session();
  if (!s.conversation.view.messages.length) return host.notice('Nothing to export yet', 'info');
  const { format, name } = exportTarget(args);
  const file = conversationFile(namedAsRan(s.conversation.view.messages), s, format);
  host.save(name, file.text, file.mime);
}

/** /memory and its subcommands (src/memory/commands.ts). */
export async function cmdMemory(ctx: CommandContext) {
  const { host, rest } = ctx;
  const { config, model, holdsMoney } = host.session();
  const r = await runMemoryCommand(config, rest, 'conversation', { inUse: model, holdsMoney });
  if (r.markdown) host.say(r.markdown);
  if (r.notice) host.notice(r.notice.text, r.notice.tone);
}

/** /todos: the open to-dos. Their words are someone's own, not Markdown. */
export function cmdTodos(ctx: CommandContext) {
  const rows = store.listTodos().map((t) => {
    const due = t.due ? ` _(due ${literalMarkdown(t.due)})_` : '';
    return `- [ ] ${literalMarkdown(t.text)}${due} \`#${t.id}\``;
  });
  ctx.host.say(rows.length ? `**Todos**\n\n${rows.join('\n')}` : '_No open todos._');
}

/** Where a failing turn would go, for /config: nowhere when escalation is off or would leave a hosted model. */
function escalationLine(s: ReturnType<CommandContext['host']['session']>): string {
  const heavy = s.config.models.heavy;
  if (!s.escalateAfter) return `escalation never → \`${heavy}\``;
  if (!s.mayEscalateTo(heavy)) return `escalation never: \`${s.model}\` is hosted and \`${heavy}\` is local`;
  return `escalation after ${s.escalateAfter} failures → \`${heavy}\``;
}

export function cmdConfig(ctx: CommandContext) {
  const s = ctx.host.session();
  ensureConfigFile();
  ctx.host.say(
    [
      `- Config: \`${tildify(configPath())}\``,
      `- Persona: \`${tildify(personaPath())}\` _(free-form notes on how quail should talk to you)_`,
      `- Change settings: \`/settings\``,
      `- Custom commands: \`${tildify(commandsDir())}/*.md\` and \`.quail/commands/*.md\``,
      `- Web search: ${searchProvider(s.config) ?? `not configured — ${advice('searchSetup')}`}`,
      `- Grounding: ${isProjectMode(s.mode) ? 'only in ask and chat' : s.grounding} · ${escalationLine(s)}`,
    ].join('\n'),
  );
}
