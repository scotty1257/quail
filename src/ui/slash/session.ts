/** Commands about the session as a whole: switching mode, /resume, /copy, /export, /memory, /todos and /config. */
import { writeFileSync } from 'node:fs';
import { stripContext, toMarkdown } from '../../attachments';
import { ensureConfigFile } from '../../config';
import { commandsDir, configPath, personaPath } from '../../paths';
import { resolvePath } from '../../pathutil';
import * as store from '../../store/db';
import { searchProvider } from '../../tools/web';
import { ago, tildify } from '../../util/format';
import { copyToClipboard, pickCopy } from '../clipboard';
import { resumeSession, switchMode } from '../lifecycle';

import type { SlashContext } from './context';

/** /code and /chat: carry on this conversation in the other mode, with its prompt, tools and default model. */
export function cmdSwitchMode(ctx: SlashContext) {
  const { s, cmd, notice, rerender, switchSession } = ctx;
  const mode = cmd === '/code' ? 'code' : 'chat';
  if (s.mode === mode) return notice(`Already in ${mode} mode`, 'info');
  const next = switchMode(s, mode);
  switchSession(next);
  const model = next.model === s.model ? '' : ` Model → ${next.model}.`;
  notice(
    mode === 'code'
      ? `Code mode: quail can now edit files and run commands in this folder.${model} Type /chat to go back.`
      : `Chat mode: the personal assistant, with no file edits or commands.${model} Type /code to go back.`,
    'ok',
  );
  rerender();
}

export function cmdResume(ctx: SlashContext) {
  const { s, cmd, arg, notice, reset, clearScreen, replay, setPicker, switchSession } = ctx;
  store.repairTitles(stripContext);
  const sessions = (cmd === '/sessions' && arg ? store.searchSessions(arg, 20) : store.listSessions(s.mode, 20)).filter(
    (x) => x.id !== s.id,
  );
  if (!sessions.length) return notice(arg ? `No sessions mention “${arg}”` : 'No earlier sessions', 'info');
  const load = (id: string) => {
    const row = store.loadSession(id);
    if (!row) return notice('Session not found', 'error');
    const next = resumeSession(s, row);
    switchSession(next);
    clearScreen();
    reset();
    setTimeout(() => {
      replay(next);
      notice(`Resumed “${next.title ?? 'session'}”`, 'ok');
    }, 0);
  };
  if (cmd === '/resume' && arg) load(arg);
  else
    setPicker({
      title: arg ? `Sessions mentioning “${arg}”` : 'Resume a session',
      items: sessions.map((x) => ({
        label: x.title ?? '(untitled)',
        value: x.id,
        hint: `${x.mode} · ${ago(x.updated)} · ${tildify(x.cwd)}`,
      })),
      onSelect: load,
    });
}

export function cmdCopy(ctx: SlashContext) {
  const { s, arg, notice, md } = ctx;
  const last = [...s.messages].reverse().find((m) => m.role === 'assistant' && m.content.trim());
  if (!last) return notice('Nothing to copy yet', 'info');
  const pick = pickCopy(last.content, arg);
  if (pick.kind === 'info') return notice(pick.text, 'info');
  if (pick.kind === 'list') {
    md(pick.md);
    return;
  }
  const { text, what } = pick;
  notice(
    copyToClipboard(text) ? `Copied ${what} (${text.length.toLocaleString()} chars)` : 'Clipboard unavailable',
    'ok',
  );
}

export function cmdExport(ctx: SlashContext) {
  const { s, arg, notice } = ctx;
  if (!s.messages.length) return notice('Nothing to export yet', 'info');
  // `~/notes.md` and `notes.md` mean what they would in the shell: under HOME, or in the session's folder.
  const file = resolvePath(s.cwd, arg || `quail-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.md`);
  try {
    writeFileSync(file, toMarkdown(s.title ?? 'quail conversation', s.model, s.messages));
    notice(`Saved ${tildify(file)}`, 'ok');
  } catch (e) {
    notice((e as Error).message, 'error');
  }
}

export function cmdMemory(ctx: SlashContext) {
  const { rest, notice, md } = ctx;
  if (rest[0] === 'forget' && rest[1]) {
    const ok = store.deleteMemory(Number(rest[1].replace('#', '')));
    return notice(ok ? `Forgot #${rest[1]}` : `No memory ${rest[1]}`, ok ? 'ok' : 'error');
  }
  const mems = store.allMemories(50);
  md(
    mems.length
      ? `**What I remember** _(\`/memory forget <id>\` to remove)_\n\n${mems.map((m) => `- ${m.text} \`#${m.id}\``).join('\n')}`
      : "_No memories yet. Tell me about yourself and I'll remember what matters._",
  );
}

export function cmdTodos(ctx: SlashContext) {
  const { md } = ctx;
  const todos = store.listTodos();
  md(
    todos.length
      ? `**Todos**\n\n${todos.map((t) => `- [ ] ${t.text}${t.due ? ` _(due ${t.due})_` : ''} \`#${t.id}\``).join('\n')}`
      : '_No open todos._',
  );
}

export function cmdConfig(ctx: SlashContext) {
  const { s, md } = ctx;
  ensureConfigFile();
  md(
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
