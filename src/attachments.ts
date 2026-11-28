import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync, type Stats, statSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import type { Message } from 'ollama';
import { dataDir } from './paths';
import { ensurePrivateDir } from './privatefs';
import { decide, type Rules, readBlocked } from './settings';
import { resolvePath } from './tools/fs';

const IMAGE_RE = /\.(png|jpe?g|gif|webp|bmp|heic)$/i;

/**
 * Find image paths in a message (typed, pasted, or dragged into the terminal — which
 * escapes spaces as "\ " or wraps the path in quotes) and turn them into attachments.
 */
export function extractImages(text: string, cwd: string): { text: string; images: string[]; names: string[] } {
  const images: string[] = [];
  const names: string[] = [];
  const candidates = /'([^']+)'|"([^"]+)"|((?:[^\s\\]|\\ )+)/g;
  let out = text;
  for (const m of text.matchAll(candidates)) {
    const raw = m[1] ?? m[2] ?? m[3];
    if (!raw || !IMAGE_RE.test(raw)) continue;
    const p = resolvePath(cwd, raw.replace(/\\ /g, ' '));
    try {
      if (!existsSync(p) || statSync(p).size > 20_000_000) continue;
      images.push(readFileSync(p).toString('base64'));
      names.push(basename(p));
      out = out.replace(m[0], `[image: ${basename(p)}]`);
    } catch {
      // Unreadable: leave the path in the text as typed.
    }
  }
  return { text: out, images, names };
}

/**
 * Save the image on the clipboard (macOS) as a PNG and return its path, or undefined when the clipboard holds no
 * image. The path is typed into the input, where extractImages attaches it like a dragged-in file.
 */
export function pasteClipboardImage(dir = join(dataDir(), 'pastes')): string | undefined {
  if (process.platform !== 'darwin') return undefined;
  try {
    ensurePrivateDir(dir);
    // Pastes are only needed while the conversation that used them is fresh: keep a week.
    for (const f of readdirSync(dir)) {
      const p = join(dir, f);
      if (Date.now() - statSync(p).mtimeMs > 7 * 86_400_000) rmSync(p, { force: true });
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const file = join(dir, `paste-${stamp}.png`);
    execFileSync(
      'osascript',
      [
        '-e',
        `set f to open for access (POSIX file "${file}") with write permission`,
        '-e',
        'try',
        '-e',
        'write (the clipboard as «class PNGf») to f',
        '-e',
        'end try',
        '-e',
        'close access f',
      ],
      { stdio: 'ignore', timeout: 5000 },
    );
    if (!existsSync(file) || statSync(file).size === 0) {
      rmSync(file, { force: true });
      return undefined;
    }
    return file;
  } catch {
    return undefined;
  }
}

/** Render a conversation as Markdown for /export. */
export function toMarkdown(title: string, model: string, messages: Message[]): string {
  const lines = [`# ${title}`, '', `_${new Date().toLocaleString()} · ${model}_`, ''];
  for (const m of messages) {
    if (m.role === 'user' && isHarnessMessage(m.content)) lines.push(`> ⚙ ${m.content.split('\n')[0]}`, '');
    else if (m.role === 'user') lines.push('## You', '', stripContext(m.content), '');
    else if (m.role === 'assistant') {
      if (m.content.trim()) lines.push('## quail', '', m.content, '');
      for (const c of m.tool_calls ?? [])
        lines.push(`> 🔧 \`${c.function.name}\` ${JSON.stringify(c.function.arguments)}`, '');
    }
  }
  return lines.join('\n');
}

/**
 * `@path` mentions: attach the file (or a directory listing) to the message.
 * The text keeps the mention; the contents go in an <attached_files> block at the end.
 * Only regular files and directories are read: a device (`@/dev/zero`) never ends and a named pipe blocks until
 * something writes to it. A mention that can't be read is skipped with a one-line note, so the send still goes through.
 *
 * Read rules apply as they do to read_file, with one difference: the user typed the mention, so an ask rule counts as
 * approved. A deny rule still wins, and a directory listing leaves out what a deny rule covers. Secret paths
 * (secretPathReason) are attached without asking, because the user named them explicitly.
 */
export function expandMentions(text: string, cwd: string, rules: Rules): { text: string; files: string[] } {
  const files: string[] = [];
  const blocks: string[] = [];
  let budget = 60_000;
  for (const m of text.matchAll(/(^|\s)@((?:[^\s\\]|\\ )+)/g)) {
    const raw = m[2].replace(/\\ /g, ' ').replace(/[,.;:!?)]+$/, '');
    if (IMAGE_RE.test(raw)) continue; // images are attached separately
    const p = resolvePath(cwd, raw);
    let info: Stats;
    try {
      info = statSync(p);
    } catch {
      continue;
    }
    const rel = relative(cwd, p) || '.';
    if (files.includes(rel)) continue;
    if (!info.isDirectory() && !info.isFile()) {
      blocks.push(skippedNote(rel, 'not a regular file'));
      continue;
    }
    if (decide(rules, info.isDirectory() ? 'list_dir' : 'read_file', { path: p }, cwd) === 'deny') {
      blocks.push(skippedNote(rel, 'a deny rule in your permissions covers it'));
      continue;
    }
    const cap = Math.min(30_000, budget);
    if (info.isFile() && info.size > 2_000_000) continue;
    if (info.isFile() && cap <= 0) break;
    let block: { text: string; chars: number } | undefined;
    try {
      block = info.isDirectory() ? { text: directoryBlock(p, rel, rules, cwd), chars: 0 } : fileBlock(p, rel, cap);
    } catch (e) {
      blocks.push(skippedNote(rel, `couldn't read it (${(e as NodeJS.ErrnoException).code ?? 'error'})`));
      continue;
    }
    if (!block) continue;
    budget -= block.chars;
    blocks.push(block.text);
    files.push(rel);
  }
  if (!blocks.length) return { text, files };
  return { text: `${text}\n\n<attached_files>\n${blocks.join('\n')}\n</attached_files>`, files };
}

/** The note left in place of a mention that wasn't attached, so the model knows why it's missing. */
const skippedNote = (rel: string, why: string) => `<skipped path="${rel}">${why}</skipped>`;

/**
 * A directory's first 200 entries, without node_modules, .git and what a deny rule covers. The directory itself
 * counts as approved (the user named it), so ask rules inside it don't hide anything, as readBlocked does for grep.
 */
function directoryBlock(p: string, rel: string, rules: Rules, cwd: string): string {
  const entries = readdirSync(p, { withFileTypes: true })
    .filter((e) => !['node_modules', '.git'].includes(e.name))
    .filter((e) => !readBlocked(rules, 'list_dir', join(p, e.name), cwd, p))
    .slice(0, 200)
    .map((e) => `${e.name}${e.isDirectory() ? '/' : ''}`);
  return `<directory path="${rel}">\n${entries.join('\n')}\n</directory>`;
}

/** A text file cut to `cap` characters and the characters it used, or undefined for a binary file (a NUL byte). */
function fileBlock(p: string, rel: string, cap: number): { text: string; chars: number } | undefined {
  let body = readFileSync(p, 'utf8');
  if (body.includes('\u0000')) return undefined;
  if (body.length > cap) body = `${body.slice(0, cap)}\n… [truncated; read_file ${rel} with offset for the rest]`;
  return { text: `<file path="${rel}">\n${body}\n</file>`, chars: body.length };
}

/** What the user ran with `!cmd`, as context for the next turn. */
export function shellContext(command: string, output: string, code: number | null): string {
  return `<user_shell command=${JSON.stringify(command)} exit="${code}">\n${output.slice(-12000)}\n</user_shell>`;
}

/** Remove injected context (web results, git status, hooks, attachments) from a stored user message, for display. */
/**
 * Messages quail sends in the user's role to steer the model — plan approval or feedback, a failed automatic check,
 * a stop hook — rather than something you typed.
 */
export function isHarnessMessage(content: string): boolean {
  return /^\[(plan feedback|plan approved[^\]]*|automatic check|Stop hook)\]/.test(content);
}

export function stripContext(content: string): string {
  const shell = content.match(/^<user_shell command=("(?:[^"\\]|\\.)*")/);
  if (shell) {
    try {
      return `! ${JSON.parse(shell[1])}`;
    } catch {}
  }
  let out = content
    .replace(/\n\n<reminder>[\s\S]*<\/reminder>$/, '')
    .replace(/\n\n<attached_files>[\s\S]*<\/attached_files>$/, '');
  // Blocks the harness puts in front of what you typed, in whatever order they were added.
  for (let prev = ''; prev !== out; ) {
    prev = out;
    out = out
      .replace(/^<conversation_summary>[\s\S]*?<\/conversation_summary>\n\n/, '')
      .replace(/^<context>[\s\S]*?<\/context>\n\n/, '')
      .replace(/^<web_results[\s\S]*?<\/web_results>\n[^\n]*\n\n/, '')
      .replace(/^<git_status>[\s\S]*?<\/git_status>\n\n/, '')
      .replace(/^<api_reference>[\s\S]*?<\/api_reference>\n\n/, '')
      .replace(/^<hook_context>[\s\S]*?<\/hook_context>\n\n/, '');
  }
  return out;
}
