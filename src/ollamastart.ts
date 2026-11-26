import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { listModels } from './llm/client';

/** The `ollama` binary: on PATH, or inside the macOS app. */
export function findOllama(): string | undefined {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    const p = join(dir, 'ollama');
    if (dir && existsSync(p)) return p;
  }
  const app = '/Applications/Ollama.app/Contents/Resources/ollama';
  return existsSync(app) ? app : undefined;
}

/** Only a server on this machine can be started from here. */
export function isLocalHost(host: string): boolean {
  try {
    const u = new URL(host.includes('://') ? host : `http://${host}`);
    return ['127.0.0.1', 'localhost', '::1', '[::1]', '0.0.0.0'].includes(u.hostname);
  } catch {
    return false;
  }
}

/**
 * Start `ollama serve` in the background for `host` (bound to its address and port) and wait until it answers.
 * It keeps running after quail exits, as if you had started it yourself. Returns false when it can't.
 */
export async function startOllama(host: string, o: { timeoutMs?: number; log?: (s: string) => void } = {}): Promise<boolean> {
  if (!isLocalHost(host)) return false;
  const bin = findOllama();
  if (!bin) return false;
  const u = new URL(host.includes('://') ? host : `http://${host}`);
  o.log?.(`Starting Ollama (${bin} serve)…`);
  try {
    const child = spawn(bin, ['serve'], { detached: true, stdio: 'ignore', env: { ...process.env, OLLAMA_HOST: `${u.hostname}:${u.port || 11434}` } });
    child.on('error', () => {});
    child.unref();
  } catch {
    return false;
  }
  const until = Date.now() + (o.timeoutMs ?? 15_000);
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 300));
    try {
      await listModels(host);
      return true;
    } catch {}
  }
  return false;
}
