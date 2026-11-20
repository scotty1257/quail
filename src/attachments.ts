import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import type { Message } from 'ollama';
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
      continue;
    }
  }
  return { text: out, images, names };
}

/** Render a conversation as Markdown for /export. */
export function toMarkdown(title: string, model: string, messages: Message[]): string {
  const lines = [`# ${title}`, '', `_${new Date().toLocaleString()} · ${model}_`, ''];
  for (const m of messages) {
    if (m.role === 'user') lines.push('## You', '', stripContext(m.content), '');
    else if (m.role === 'assistant') {
      if (m.content.trim()) lines.push('## quail', '', m.content, '');
      for (const c of m.tool_calls ?? []) lines.push(`> 🔧 \`${c.function.name}\` ${JSON.stringify(c.function.arguments)}`, '');
    }
  }
  return lines.join('\n');
}

/** Remove injected web context from a stored user message, for display. */
export function stripContext(content: string): string {
  return content.replace(/^<web_results[\s\S]*?<\/web_results>\n[^\n]*\n\n/, '');
}
