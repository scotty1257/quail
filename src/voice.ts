import { type ChildProcess, spawn } from 'node:child_process';

/** Turn a Markdown answer into something worth hearing: no code, links read as their text, no markup. */
export function speakable(md: string, max = 2000): string {
  let t = md
    .replace(/```[\s\S]*?```/g, ' (code omitted) ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, 'a link')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+\.\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/^\s*\|?[-:| ]+\|[-:| ]*$/gm, '')
    .replace(/\|/g, ', ')
    .replace(/(\*\*|__|\*|_|~~)(.+?)\1/g, '$2')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{2,}/g, '\n')
    .trim();
  if (t.length > max) {
    const cut = t.slice(0, max);
    const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('\n'));
    t = (end > max / 2 ? cut.slice(0, end + 1) : cut) + ' … The rest is on screen.';
  }
  return t;
}

let current: ChildProcess | undefined;

/** Stop whatever is being read out. */
export function stopSpeaking() {
  current?.kill();
  current = undefined;
}

/** Read text aloud with macOS `say` (a new answer interrupts the previous one). Returns false where it can't. */
export function speak(text: string, o: { voice?: string; rate?: number } = {}): boolean {
  if (process.platform !== 'darwin' || !text.trim()) return false;
  stopSpeaking();
  const args = [...(o.voice ? ['-v', o.voice] : []), ...(o.rate ? ['-r', String(o.rate)] : [])];
  try {
    const child = spawn('say', args, { stdio: ['pipe', 'ignore', 'ignore'] });
    child.on('error', () => {});
    child.stdin?.on('error', () => {});
    child.stdin?.end(text);
    child.on('exit', () => {
      if (current === child) current = undefined;
    });
    current = child;
    return true;
  } catch {
    return false;
  }
}

/** AppleScript string literal. */
const asString = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/** The osascript arguments for a Notification Center banner. */
export function notificationScript(title: string, subtitle: string, body: string): string[] {
  const oneLine = (s: string, n: number) => s.replace(/\s+/g, ' ').trim().slice(0, n);
  return [
    '-e',
    `display notification ${asString(oneLine(body, 200) || 'Done')} with title ${asString(oneLine(title, 60))} subtitle ${asString(oneLine(subtitle, 80))}`,
  ];
}

/** Show a macOS notification (no-op elsewhere). */
export function notify(title: string, subtitle: string, body: string) {
  if (process.platform !== 'darwin') return;
  try {
    const child = spawn('osascript', notificationScript(title, subtitle, body), { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
  } catch {}
}
