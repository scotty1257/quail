import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { listModels } from '../llm/client';
import { isLocalHost } from '../util/http';
import { untilStopped } from '../util/within';
import { noteServerSeen } from './seen';

/**
 * The `ollama` binary: QUAIL_OLLAMA_BIN when set (the test setup points it at a missing file, so no test can leave a
 * real `ollama serve` running), else on PATH, else inside the macOS app.
 */
function findOllama(): string | undefined {
  const override = process.env.QUAIL_OLLAMA_BIN;
  if (override) return existsSync(override) ? override : undefined;
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    const p = join(dir, 'ollama');
    if (dir && existsSync(p)) return p;
  }
  const app = '/Applications/Ollama.app/Contents/Resources/ollama';
  return existsSync(app) ? app : undefined;
}

/**
 * The hosts whose `ollama serve` quail started and that still runs. A message sent while it starts, after Stop ended the
 * wait of the one before, waits for it instead of starting a second.
 */
const running = new Set<string>();

/**
 * Start `ollama serve` in the background for `host` (bound to its address and port) and wait until it answers.
 * It keeps running after quail exits, as if you had started it yourself. Returns false when it can't, and at once when
 * `signal` aborts, which ends the wait and not the server.
 */
export async function startOllama(
  host: string,
  o: { timeoutMs?: number; signal?: AbortSignal; log?: (s: string) => void } = {},
): Promise<boolean> {
  if (!isLocalHost(host)) return false;
  const bin = findOllama();
  if (!bin) return false;
  let waitsForEarlier = running.has(host);
  if (!waitsForEarlier && !launch(bin, host, o.log)) return false;
  const until = Date.now() + (o.timeoutMs ?? 15_000);
  while (Date.now() < until) {
    await untilStopped(o.signal, new Promise((r) => setTimeout(r, 300)));
    if (o.signal?.aborted) return false;
    if (waitsForEarlier && !running.has(host)) {
      waitsForEarlier = false; // it was on its way out, as after pkill
      if (!launch(bin, host, o.log)) return false;
    }
    try {
      await listModels(host);
      noteServerSeen(host);
      return true;
    } catch {}
  }
  return false;
}

/** Runs `ollama serve` for `host`, detached. False when it could not be run. */
function launch(bin: string, host: string, log?: (s: string) => void): boolean {
  const u = new URL(host.includes('://') ? host : `http://${host}`);
  log?.(`Starting Ollama (${bin} serve)…`);
  try {
    const child = spawn(bin, ['serve'], {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, OLLAMA_HOST: `${u.hostname}:${u.port || 11434}` },
    });
    running.add(host);
    child.on('error', () => running.delete(host));
    child.on('exit', () => running.delete(host));
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/** "llama3.2:1b  ▕████████░░░░▏ 52% · 1.1/2.0 GB" for one pull progress event. */
export function pullLine(
  model: string,
  ev: { status?: string; completed?: number; total?: number },
  width = 24,
): string {
  if (!ev.total || ev.completed === undefined) return `${model}  ${ev.status ?? ''}`;
  const share = Math.max(0, Math.min(1, ev.completed / ev.total));
  const full = Math.round(share * width);
  const gb = (n: number) => (n / 1e9).toFixed(n >= 1e10 ? 0 : 1);
  return `${model}  ▕${'█'.repeat(full)}${'░'.repeat(width - full)}▏ ${Math.round(share * 100)}% · ${gb(ev.completed)}/${gb(ev.total)} GB`;
}

/** Pull a model, reporting progress; resolves when it's ready. */
export async function pullModel(host: string, model: string, onProgress: (line: string) => void): Promise<void> {
  const { ollamaClient } = await import('../llm/ollama');
  const stream = await ollamaClient(host).pull({ model, stream: true });
  let last = '';
  for await (const ev of stream) {
    const line = pullLine(model, ev);
    if (line !== last) onProgress((last = line));
  }
}

/** Ask a yes/no question on the terminal (enter = yes). */
export async function confirm(question: string): Promise<boolean> {
  const { createInterface } = await import('node:readline/promises');
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const a = (await rl.question(`${question} [Y/n] `)).trim().toLowerCase();
    return a === '' || a === 'y' || a === 'yes';
  } finally {
    rl.close();
  }
}
