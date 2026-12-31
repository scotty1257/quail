import { createHash } from 'node:crypto';
import { chmodSync, existsSync, readdirSync, rmSync, statSync, utimesSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Config } from '../config';
import { managedLocal, ownsSlotFolder } from '../models/llamastart';
import { slotsDir } from '../paths';
import { appendPrivateFile } from '../privatefs';
import type { Stats } from './client';
import { llamaLogPath, mustLoad } from './llamalog';

/**
 * llama-server's prompt cache, kept on disk across sessions (`[local] slotCache`). Every session in a mode starts with
 * the same system prompt and tool schemas, and on the 48 GB Mac reading them is several seconds of prefill before the
 * first word. llama-server can write a slot's KV cache to a file and read it back (`POST /slots/0?action=save|restore`
 * with `--slot-save-path`), so the first session in a mode saves its slot after its first reply and every later one
 * restores it before its first request: the server then reuses the prefix and re-reads only the new message.
 *
 * Measured on the 48 GB Mac (llama.cpp 1.2.0, router mode as quail runs it, a 9,135-token prompt): a cold request
 * spent 13.0 s in prefill; after a restore (0.3 s for the 1.6 GB file of a 3B model) it reused 9,125 tokens of a
 * prompt with a different last message and took 0.4 s. A hybrid model (LFM3, recurrent layers) restored as well:
 * 7,512 of 7,524 tokens reused, against 1.6 s cold.
 *
 * With `-np 1` the server has one slot, and a restore replaces whatever it held, so only a new conversation's first
 * request restores: never a resumed one (the slot may still hold all of it), never a subagent (it shares its parent's
 * slot), never what quail started itself (its short prompt would push out the file of one of the owner's modes, and the
 * file holds the first exchange too, which can be a stranger's mail), and only on quail's own server with one slot. The
 * router needs the model named in the body (`{ model, filename }`); without it the answer is 400 "model name is
 * missing". A restore of a model that isn't loaded loads it, as a chat request would. Nothing here ever reaches the
 * user: a failure costs only the prefill it would have saved, and is written to llama-server.log.
 */

/** How many slot files are kept, newest used first: one per mode's prompt and model in use, each up to a few GB. */
export const SLOT_FILES_KEPT = 4;

/** How long a restore may take: on a router it loads the model first, about a minute for the 35B from a cold disk. */
const RESTORE_TIMEOUT_MS = 120_000;
const SAVE_TIMEOUT_MS = 60_000;

/**
 * The file a prefix's slot is saved as: sha256 of the model's identity and the prefix bytes, so a different model,
 * a changed GGUF or different server arguments never restore a cache that doesn't fit them.
 */
export function slotFile(prefixBytes: string, model: string): string {
  return `${createHash('sha256').update(model).update('\0').update(prefixBytes).digest('hex')}.bin`;
}

/** The frozen prefix as it is sent: the system prompt, then the tool schemas. */
export function prefixBytes(prefix: { system: string; tools: unknown[] }): string {
  return `${prefix.system}\0${JSON.stringify(prefix.tools)}`;
}

/** Whether llama-server arguments choose one slot (`-np 1`, `--parallel 1`, or either with `=1`). */
export function singleSlot(args: string[]): boolean {
  return args.some(
    (a, i) => ((a === '-np' || a === '--parallel') && args[i + 1] === '1') || /^(-np|--parallel)=1$/.test(a),
  );
}

/** A line in llama-server.log, where the server's own messages about the same slot are. Never throws. */
function note(line: string): void {
  try {
    appendPrivateFile(llamaLogPath(), `--- quail slot cache ${new Date().toISOString()}: ${line}\n`);
  } catch {}
}

/** The value after `flag` in an argument list. */
const argAfter = (args: string[], flag: string) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};

/** Arguments without `--port <n>`: the router may give the model's server another port each time it loads it. */
const withoutPort = (args: string[]) => args.filter((a, i) => a !== '--port' && args[i - 1] !== '--port');

/** The router's list of its models. Throws when nothing answers at `root`. */
const askRouter = (root: string, signal: AbortSignal) =>
  fetch(`${root}/v1/models`, { signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });

/**
 * An identity for `id` as the router that answered `res` (askRouter) runs it: its server's arguments and its GGUF's
 * size and modification time. Undefined when the router doesn't list the model, its server doesn't save slots in
 * quail's folder (an older server, another data folder's), or the GGUF can't be read: then a saved cache can't be
 * vouched for, so none is used. `mustLoad` says that the router doesn't hold the model yet.
 */
async function routerSlot(res: Response, id: string): Promise<{ identity: string; mustLoad: boolean } | undefined> {
  if (!res.ok) return undefined;
  const data = ((await res.json()) as { data?: { id?: string; status?: { value?: unknown; args?: unknown } }[] }).data;
  const model = Array.isArray(data) ? data.find((m) => m?.id === id) : undefined;
  const args = model?.status?.args;
  if (!Array.isArray(args) || !args.every((a) => typeof a === 'string')) return undefined;
  const dir = argAfter(args, '--slot-save-path');
  if (!dir || resolve(dir) !== resolve(slotsDir())) return undefined;
  const gguf = argAfter(args, '--model');
  if (!gguf) return undefined;
  const st = statSync(gguf);
  // The binary's path names the llama.cpp version (…/Cellar/llama.cpp/1.2.0/…), so an upgrade starts a new file.
  return { identity: JSON.stringify([id, withoutPort(args), st.size, st.mtimeMs]), mustLoad: mustLoad(model) };
}

/** POST a slot action; resolves to the server's answer, or throws with its error. */
async function slotAction(
  root: string,
  action: 'save' | 'restore',
  body: Record<string, string>,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  const res = await fetch(`${root}/slots/0?action=${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status} ${text.slice(0, 200)}`);
  return JSON.parse(text) as Record<string, unknown>;
}

/** Delete all but the `keep` most recently used slot files in `dir`. */
export function pruneSlotFiles(dir: string, keep = SLOT_FILES_KEPT): void {
  let files: { path: string; at: number }[];
  try {
    files = readdirSync(dir)
      .filter((f) => /^[0-9a-f]{64}\.bin$/.test(f))
      .map((f) => ({ path: join(dir, f), at: statSync(join(dir, f)).mtimeMs }));
  } catch {
    return;
  }
  files.sort((a, b) => b.at - a.at);
  for (const f of files.slice(keep)) rmSync(f.path, { force: true });
}

/**
 * One session's use of the saved prompt cache: restore before its first request, save after its first reply. Each is
 * done at most once, but a restore that no server answered is tried again before the next request (`answered`): quail
 * starts a server that isn't running only when a request has failed. Every failure is noted in llama-server.log and
 * otherwise ignored.
 */
export class SessionSlot {
  private file?: string;
  private prefix?: string;
  private restored = false;
  private saved = false;
  /**
   * The server has answered this session, a restore or a request. No restore after that: the slot may hold the
   * conversation, and a file that the server refused, or crashed on, would only go wrong again.
   */
  answered = false;

  constructor(
    private readonly root: string,
    /** The session's model (`local/<id>`): a save after a switch to another model would store the wrong slot. */
    readonly model: string,
  ) {}

  /** The router's id for the model. */
  private get id(): string {
    return this.model.slice('local/'.length);
  }

  /**
   * Restore the slot saved for this prefix, when there is one. Call before a request, while not `answered`. Resolves
   * to how long it took when it had to load the model first (countLoad), else to 0: the request that follows finds the
   * model there and can't tell. A restore that failed may still have loaded it, so its time counts as well.
   */
  async restore(prefix: string, signal: AbortSignal): Promise<number> {
    this.prefix = prefix;
    let loadingSince: number | undefined;
    try {
      const models = await askRouter(this.root, signal);
      this.answered = true;
      const slot = await routerSlot(models, this.id);
      if (!slot) return 0;
      this.file = slotFile(prefix, slot.identity);
      const path = join(slotsDir(), this.file);
      if (!existsSync(path)) return 0;
      if (slot.mustLoad) loadingSince = performance.now();
      const r = await slotAction(
        this.root,
        'restore',
        { model: this.id, filename: this.file },
        signal,
        RESTORE_TIMEOUT_MS,
      );
      this.restored = true;
      const now = new Date();
      utimesSync(path, now, now); // most recently used: the last to be pruned
      note(`restored ${r.n_restored ?? '?'} tokens of ${this.id} from ${this.file}`);
    } catch (e) {
      if (!signal.aborted) note(`restore for ${this.id} failed: ${(e as Error).message}`);
    }
    return loadingSince === undefined ? 0 : Math.round(performance.now() - loadingSince);
  }

  /**
   * Save the slot after the session's first successful reply, unless it was restored from the same file (which
   * already holds this prefix). Keeps the SLOT_FILES_KEPT newest files.
   */
  async save(signal: AbortSignal): Promise<void> {
    if (this.saved || this.restored || this.prefix === undefined) return;
    this.saved = true;
    try {
      // No name yet when the server answered the first request but no restore before it, as when it was just coming up.
      if (!this.file) {
        const slot = await routerSlot(await askRouter(this.root, signal), this.id);
        if (!slot) return;
        this.file = slotFile(this.prefix, slot.identity);
      }
      const r = await slotAction(this.root, 'save', { model: this.id, filename: this.file }, signal, SAVE_TIMEOUT_MS);
      const path = join(slotsDir(), this.file);
      if (existsSync(path)) chmodSync(path, 0o600); // the server writes it 0644: it holds the conversation's text
      note(`saved ${r.n_saved ?? '?'} tokens of ${this.id} to ${this.file}`);
      pruneSlotFiles(slotsDir());
    } catch (e) {
      if (!signal.aborted) note(`save for ${this.id} failed: ${(e as Error).message}`);
    }
  }
}

/** A request's stats with the `ms` that a restore before it spent loading the model, which the owner waited for too. */
export function countLoad(stats: Stats, ms: number): Stats {
  const m = stats.metrics;
  const wallMs = m.wallMs + ms;
  const metrics = { ...m, reloaded: true, loadMs: m.loadMs + ms, ttftMs: m.ttftMs + ms, wallMs };
  return { ...stats, seconds: wallMs / 1000, metrics };
}

/**
 * The slot cache for a session on `model`, or undefined when it doesn't apply: a model that isn't on quail's own
 * llama-server, `[local] slotCache` off, `[local] args` choosing their own slot folder, or more than one slot (a
 * restore into slot 0 could replace another conversation's cache).
 */
export function sessionSlot(config: Config, model: string): SessionSlot | undefined {
  const local = managedLocal(config, model);
  if (!local || !ownsSlotFolder(local) || !singleSlot(local.args)) return undefined;
  return new SessionSlot(`http://127.0.0.1:${local.port}`, model);
}
