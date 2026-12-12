/** Commands about the session as a whole: switching mode, /resume, /copy, /export, /memory, /todos and /config. */
import { stripContext, toMarkdown } from '../../attachments';
import { ensureConfigFile } from '../../config';
import { runMemoryCommand } from '../../memory/commands';
import { commandsDir, configPath, personaPath } from '../../paths';
import * as store from '../../store/db';
import { searchProvider } from '../../tools/web';
import { ago, tildify } from '../../util/format';
import { pickCopy } from '../copy';
import { resumeSession, switchMode } from '../lifecycle';
import type { CommandContext } from './host';

/** /code and /chat: carry on this conversation in the other mode, with its prompt, tools and default model. */
export function cmdSwitchMode(ctx: CommandContext) {
  const { host, cmd } = ctx;
  const s = host.session();
  const notice = host.notice;
  const mode = cmd === '/code' ? 'code' : 'chat';
  if (s.mode === mode) return notice(`Already in ${mode} mode`, 'info');
  const next = switchMode(s, mode);
  host.replaceSession(next);
  const model = next.model === s.model ? '' : ` Model → ${next.model}.`;
  notice(
    mode === 'code'
      ? `Code mode: quail can now edit files and run commands in this folder.${model} Type /chat to go back.`
      : `Chat mode: the personal assistant, with no file edits or commands.${model} Type /code to go back.`,
    'ok',
  );
  host.refresh();
}

export async function cmdResume(ctx: CommandContext) {
  const { host, cmd, arg } = ctx;
  const s = host.session();
  const notice = host.notice;
  store.repairTitles(stripContext);
  const sessions = (cmd === '/sessions' && arg ? store.searchSessions(arg, 20) : store.listSessions(s.mode, 20)).filter(
    (x) => x.id !== s.id,
  );
  if (!sessions.length) return notice(arg ? `No sessions mention “${arg}”` : 'No earlier sessions', 'info');
  const load = async (id: string) => {
    const row = store.loadSession(id);
    if (!row) return notice('Session not found', 'error');
    const next = resumeSession(s, row);
    host.replaceSession(next);
    await host.resetTranscript();
    notice(`Resumed “${next.title ?? 'session'}”`, 'ok');
  };
  if (cmd === '/resume' && arg) return load(arg);
  const id = await host.pick({
    title: arg ? `Sessions mentioning “${arg}”` : 'Resume a session',
    items: sessions.map((x) => ({
      label: x.title ?? '(untitled)',
      value: x.id,
      hint: `${x.mode} · ${ago(x.updated)} · ${tildify(x.cwd)}`,
    })),
  });
  if (id !== undefined) await load(id);
}

export function cmdCopy(ctx: CommandContext) {
  const { host, arg } = ctx;
  const s = host.session();
  const notice = host.notice;
  const last = [...s.messages].reverse().find((m) => m.role === 'assistant' && m.content.trim());
  if (!last) return notice('Nothing to copy yet', 'info');
  const pick = pickCopy(last.content, arg);
  if (pick.kind === 'info') return notice(pick.text, 'info');
  if (pick.kind === 'list') {
    host.say(pick.md);
    return;
  }
  const { text, what } = pick;
  notice(host.copy(text) ? `Copied ${what} (${text.length.toLocaleString()} chars)` : 'Clipboard unavailable', 'ok');
}

export function cmdExport(ctx: CommandContext) {
  const { host, arg } = ctx;
  const s = host.session();
  if (!s.messages.length) return host.notice('Nothing to export yet', 'info');
  const name = arg || `quail-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.md`;
  host.save(name, toMarkdown(s.title ?? 'quail conversation', s.model, s.messages));
}

/** /memory and its subcommands (src/memory/commands.ts). */
export async function cmdMemory(ctx: CommandContext) {
  const { host, rest } = ctx;
  const r = await runMemoryCommand(host.session().config, rest);
  if (r.markdown) host.say(r.markdown);
  if (r.notice) host.notice(r.notice.text, r.notice.tone);
}

export function cmdTodos(ctx: CommandContext) {
  const todos = store.listTodos();
  ctx.host.say(
    todos.length
      ? `**Todos**\n\n${todos.map((t) => `- [ ] ${t.text}${t.due ? ` _(due ${t.due})_` : ''} \`#${t.id}\``).join('\n')}`
      : '_No open todos._',
  );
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
      `- Web search: ${searchProvider(s.config) ?? 'not configured — run `quail setup search`'}`,
      `- Grounding: ${s.grounding} · escalation after ${s.escalateAfter || 'never'} failures → \`${s.config.models.heavy}\``,
    ].join('\n'),
  );
}
