import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { basename } from 'node:path';
import { type Config, keepAlive, requestCtx } from './config';
import { complete } from './llm/client';

/** Turn a natural-language request into one shell command (for the `??` shell widget). */
export async function suggestCommand(
  c: Config,
  request: string,
  cwd: string,
): Promise<{ command: string; explanation: string }> {
  let listing = '';
  try {
    listing = readdirSync(cwd).slice(0, 40).join('  ');
  } catch {}
  let git = '';
  try {
    git = execFileSync('git', ['branch', '--show-current'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1500,
    }).trim();
  } catch {}
  const shell = basename(process.env.SHELL ?? 'sh');
  const raw = await complete(c.host, {
    model: c.models.fast,
    numCtx: requestCtx(c, c.models.fast),
    keepAlive: keepAlive(c, c.models.fast),
    temperature: 0,
    format: {
      type: 'object',
      properties: { command: { type: 'string' }, explanation: { type: 'string' } },
      required: ['command', 'explanation'],
    },
    messages: [
      {
        role: 'system',
        content: `You turn requests into a single ${shell} command for ${process.platform === 'darwin' ? "macOS (BSD userland: use BSD flags for find/sed/date/stat; sed -i needs '')" : process.platform}.
Rules: one line (use && or pipes if needed); prefer common, safe tools; never use sudo unless asked; no placeholders when the context gives the real value; quote paths with spaces.
explanation: under 12 words.
Context — cwd: ${cwd}${git ? ` (git branch ${git})` : ''}; files: ${listing || '(none)'}`,
      },
      { role: 'user', content: request },
    ],
  });
  try {
    const j = JSON.parse(raw) as { command?: string; explanation?: string };
    return { command: (j.command ?? '').trim(), explanation: (j.explanation ?? '').trim() };
  } catch {
    return {
      command: raw
        .replace(/^```\w*\n?|```$/g, '')
        .trim()
        .split('\n')[0],
      explanation: '',
    };
  }
}

/**
 * The `??` widget for `eval "$(quail shell-init <shell>)"`. Both versions only put the generated command on the
 * line, for the user to read, edit and run: a small model's command never runs on the Enter that asked for it.
 *
 * bash can't accept a line from a `bind -x` function, so Enter is a macro of two keys: the first runs __quail_nl,
 * which binds the second to accept-line for an ordinary line or to a redraw for a `??` line.
 */
export function shellInit(shell: string): string {
  if (shell === 'bash') {
    return `# quail: type "?? <what you want>" and press Enter — the line becomes a command you can edit and run (bash 4+).
__quail_nl() {
  if [[ "$READLINE_LINE" == "?? "* ]]; then
    local cmd
    cmd="$(quail cmd --raw -- "\${READLINE_LINE#?? }")"
    if [[ -n "$cmd" ]]; then
      READLINE_LINE="$cmd"
      READLINE_POINT=\${#cmd}
    fi
    bind '"\\C-x\\C-w": redraw-current-line'
  else
    bind '"\\C-x\\C-w": accept-line'
  fi
}
bind -x '"\\C-x\\C-q": __quail_nl'
bind '"\\C-m": "\\C-x\\C-q\\C-x\\C-w"'
`;
  }
  return `# quail: type "?? <what you want>" and press Enter — the line becomes a command you can edit and run.
__quail_accept_line() {
  if [[ "$BUFFER" == "?? "* ]]; then
    local request="\${BUFFER#?? }"
    zle -M "quail: thinking…"
    local cmd
    cmd="$(quail cmd --raw -- "$request" 2>/dev/null)"
    zle -M ""
    if [[ -n "$cmd" ]]; then
      BUFFER="$cmd"
      CURSOR=\${#BUFFER}
      zle redisplay
    else
      zle -M "quail: couldn't come up with a command"
    fi
  else
    zle .accept-line
  fi
}
zle -N accept-line __quail_accept_line
`;
}
