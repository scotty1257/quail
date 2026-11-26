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
