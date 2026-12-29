import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { basename } from 'node:path';
import type { Config } from '../config';
import { doubtIn, jsonObjectIn } from '../llm/nearjson';
import { completeFast } from '../util/llm';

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
  const raw = await completeFast(c, {
    carries: undefined, // the owner's own words, and the names of files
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
  return readSuggestion(raw);
}

/** Where a reply has JSON that looks like the answer, whole or not. */
const JSON_ANSWER = /^\s*\{\s*["}]|\{\s*["']?(?:command|explanation)["']?\s*:/;
/** What stands before the answer's JSON: nothing, or whole lines. */
const WHOLE_LINES = /(?:^|\n)\s*$/;
/**
 * An apostrophe (`Here's`, `the users' own`), and a quoted text with both its quotes. An apostrophe stands in a word
 * that is all letters: the quote in `-d' {`, `--data'a` and `a=b' ` opens an option's value.
 * An escaped quote outside both kinds, as in `'it'\''s'`, opens and closes nothing.
 */
const CLOSED_QUOTES =
  /\\.|(?<=(?:^|[\s("])\p{L}+)'(?=\p{L})|(?<=(?:^|[\s("])\p{L}*s)'(?=[ ,.])|'[^']*'|"(?:[^"\\]|\\.)*"/gsu;
/** Whether a quote or a here-document is still open after `text`: what follows is then data that a command sends. */
const opensData = (text: string) => /<</.test(text) || /['"]/.test(text.replace(CLOSED_QUOTES, ''));
/** The start of a JSON array. The shell's own `[ "$a" = b ]` has a space after the bracket, and no comma. */
const JSON_ARRAY = /^\s*\[(?:["'{\]\n]|\["|\s*\{|\s*"[^"]*"\s*,)/;

/**
 * The command in the model's reply. A server that ignores `format` can answer with the command itself, perhaps in a
 * code fence; JSON that can't be read gives no command, so that neither it nor half a command lands on the line. The
 * same for JSON whose backslashes can be read in two ways: a command that is nearly the right one is another command.
 * JSON is the answer only where it starts a line. Elsewhere it may be data, and the "command" in it one that nobody
 * asked for (`curl … -d '{"command": "reboot"}'`), so such a reply gives none.
 */
function readSuggestion(raw: string): { command: string; explanation: string } {
  const text = raw.trim().replace(/^```\w*\n?|```$/g, '');
  if (JSON_ARRAY.test(text)) return { command: '', explanation: '' };
  const at = text.search(JSON_ANSWER);
  if (at < 0) return { command: text.trim().split('\n')[0], explanation: '' };
  const before = text.slice(0, at);
  const isAnswer = WHOLE_LINES.test(before) && !opensData(before);
  const read = isAnswer ? jsonObjectIn(text.slice(at)) : undefined;
  const j = doubtIn(read) ? undefined : read;
  const field = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  return { command: field(j?.command), explanation: field(j?.explanation) };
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
