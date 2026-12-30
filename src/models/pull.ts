import { type ExecFileSyncOptionsWithStringEncoding, execFileSync } from 'node:child_process';
import { createHash, type Hash } from 'node:crypto';
import { constants, createReadStream, readFileSync } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, rm, stat, statfs } from 'node:fs/promises';
import { get as httpGet, type IncomingMessage } from 'node:http';
import { get as httpsGet } from 'node:https';
import { join } from 'node:path';
import type { LocalServer } from '../config';
import { writePrivateFile } from '../privatefs';
import { gb } from '../util/bytes';
import { USER_AGENT } from '../util/http';
import { type HfFile, type HfQuant, modelDetails, parseQuantName } from './hf';
import { ensureLlamaServer, llamaHealth, modelsFolderPath, readModelList } from './llamastart';

/**
 * `quail pull`: download one quant of a GGUF repo from Hugging Face into the models folder, one folder per repo, so
 * the local router (#152) can offer it as `local/<folder>`. Each file is written to `<file>.part` and renamed only
 * once its size and sha256 match what the Hub lists, so a half-written file is never mistaken for a model, and an
 * interrupted pull resumes from the part with a Range request.
 */

/** Where the Hub lives; tests point this at a fake server. */
const DEFAULT_BASE_URL = 'https://huggingface.co';
/** The quant quail is tuned around (docs/performance.md): the usual balance of size and quality for a local model. */
const DEFAULT_QUANT = 'Q4_K_M';
/** A CDN that has sent nothing for a minute has dropped the connection without saying so. */
const DEFAULT_STALL_MS = 60_000;

/** Where one progress report stands, across every file of the pull. */
export interface PullProgress {
  quant: string;
  /** The file being downloaded, its base name. */
  file: string;
  /** 1-based index of that file among `fileCount` (shards, then the projector). */
  fileIndex: number;
  fileCount: number;
  /** Bytes on disk across every file, parts from an earlier run included. */
  done: number;
  /** Bytes in every file, or undefined when the Hub didn't give a size for one. */
  total?: number;
  /** Bytes per second fetched in this run (0 until something arrives). */
  bytesPerSec: number;
  /** Seconds left at that speed, when it can be told. */
  etaSec?: number;
}

/** What `statfs` reports that the space check reads; tests inject their own. */
export type StatFs = (path: string) => Promise<{ bavail: number | bigint; bsize: number | bigint }>;

export interface PullOptions {
  /** The models folder: `modelsFolderPath(config.local)` in the CLI, a temp dir in tests. */
  folder: string;
  onProgress?: (p: PullProgress) => void;
  signal?: AbortSignal;
  /** Also download the repo's vision projector (mmproj), which vision models need beside the weights. */
  projector?: boolean;
  /** HF_TOKEN is sent here, so this is for tests only and must never come from config. */
  baseUrl?: string;
  statfs?: StatFs;
  /** How long a download may send nothing before it counts as dropped. */
  stallMs?: number;
}

export interface PullResult {
  /** The name the local router gives it: `local/<id>`. */
  id: string;
  /** The folder the files went into. */
  dir: string;
  quant: string;
  /** The model's files, first shard first (the one llama-server is pointed at). */
  files: string[];
  projector?: string;
}

/**
 * The folder a pulled quant goes in, which is also its id under the router (`local/<id>`): llama-server names a model
 * in a subfolder of `--models-dir` after the folder (src/models/local.ts), and runs the first GGUF in it, so each
 * quant needs a folder of its own. The repo name lowercased without its `-gguf`, then the quant:
 * `ornith-ai/Ornith-1.5-35B-A3B-GGUF` Q4_K_M is `ornith-1.5-35b-a3b-q4_k_m`. Anything but lowercase letters, digits,
 * '.', '_' and '-' becomes '-', so the id is safe in a path and a URL and easy to type.
 */
export function localModelId(repo: string, quant: string): string {
  const name = (repo.split('/').at(-1) ?? repo).toLowerCase().replace(/-gguf$/, '');
  return `${idPart(name)}-${idPart(quant.toLowerCase())}`;
}

function idPart(s: string): string {
  return s
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+|-+$/g, '');
}

/**
 * Download one quant of `repo` (and its projector when asked), checking each file, and resolve to where it went.
 * `quant` is matched without regard to case; when it is undefined, `pickQuant` chooses. Refuses a split quant with
 * shards missing. Whether the model fits in memory is the user's call, so it is not checked. An abort or a dropped connection keeps the `.part`
 * files, so the same call picks up where it stopped.
 */
export async function pullModel(repo: string, quant: string | undefined, opts: PullOptions): Promise<PullResult> {
  const details = await modelDetails(repo, { baseUrl: opts.baseUrl, signal: opts.signal });
  const chosen = pickQuant(details.quants, quant);
  if (!chosen.complete)
    throw new Error(`${repo} ${chosen.name} is missing some of its parts on Hugging Face, so it can't be loaded`);
  const projector = opts.projector ? pickProjector(details.projectors) : undefined;
  if (opts.projector && !projector)
    throw new Error(`${repo} has no vision projector (mmproj): it can't read images, so pull it without --vision`);

  const id = localModelId(repo, chosen.name);
  const dir = join(opts.folder, id);
  await mkdir(dir, { recursive: true });
  const files = [...chosen.files, ...(projector ? [projector] : [])];
  // A borrowed n-gram table is saved as the build's last part (HfFile.saveAs, checked a plain name in hf.ts).
  const plan = files.map((f) => ({ file: f, dest: join(dir, f.saveAs ?? baseName(f.path)) }));
  await refuseOtherModels(dir, plan);
  await checkFreeSpace(dir, plan, opts.statfs ?? statfs);

  const progress = new Progress(chosen.name, plan, opts.onProgress);
  const fetched: Planned[] = [];
  for (const [i, entry] of plan.entries()) {
    progress.startFile(i);
    const url = downloadUrl(opts.baseUrl ?? DEFAULT_BASE_URL, repo, entry.file.path);
    if (await fetchFile(url, entry.file, entry.dest, progress, opts)) fetched.push(entry);
  }
  // Only now, with every file checked: a split model whose first shard had its real name while a later one was still
  // a part would be listed by the router and fail to load.
  for (const { dest } of fetched) await rename(`${dest}.part`, dest);
  writePullSource(dir, { repo, quant: chosen.name, ...(projector ? { projector: true } : {}) });
  const dests = plan.map((p) => p.dest);
  return {
    id,
    dir,
    quant: chosen.name,
    files: projector ? dests.slice(0, -1) : dests,
    projector: projector ? dests.at(-1) : undefined,
  };
}

/** Where a pulled folder came from, so /model can show the repo's details for an installed model. */
export interface PullSource {
  repo: string;
  quant: string;
  projector?: true;
}

/** The record of a pull, beside the model in its folder; a dotfile, so neither the router nor the folder scan lists it. */
const SOURCE_FILE = '.quail-source.json';

/** Best effort: a model whose record can't be written still works, it just shows no Hugging Face page in /model. */
function writePullSource(dir: string, source: PullSource): void {
  try {
    writePrivateFile(join(dir, SOURCE_FILE), `${JSON.stringify(source)}\n`);
  } catch {
    // Nothing to do: the record is a convenience.
  }
}

/** A Hub name part: letters, digits, '_', '.', '-', and not '.' or '..'. */
const NAME_PART = /^[\w.-]+$/;
const isNamePart = (s: string) => NAME_PART.test(s) && s !== '.' && s !== '..';

/** The repo and quant a model folder was pulled from, or undefined for one quail didn't pull (or pulled before #155). */
export function readPullSource(dir: string): PullSource | undefined {
  try {
    const v = JSON.parse(readFileSync(join(dir, SOURCE_FILE), 'utf8')) as Record<string, unknown>;
    if (typeof v?.repo !== 'string' || typeof v.quant !== 'string') return undefined;
    // The file is on disk where anything could have written it: only names the Hub could have given are believed.
    const parts = v.repo.split('/');
    if (parts.length !== 2 || !parts.every(isNamePart) || !NAME_PART.test(v.quant)) return undefined;
    return { repo: v.repo, quant: v.quant, ...(v.projector === true ? { projector: true } : {}) };
  } catch {
    return undefined;
  }
}

/** What a running router needs after a pull: nothing, a restart it got, or one it couldn't get. */
export type RouterAfterPull =
  | { kind: 'listed' }
  | { kind: 'down' }
  | { kind: 'restarted' }
  | { kind: 'busy'; loaded: string }
  | { kind: 'foreign' };

/** The side effects of `routerAfterPull`, injectable for tests. */
export interface RouterDeps {
  readList: (port: number) => ReturnType<typeof readModelList>;
  /** The process listening on the port and its command line, or undefined when that can't be told. */
  listener: (port: number) => { pid: number; command: string } | undefined;
  stop: (pid: number) => Promise<void>;
  start: () => Promise<void>;
}

/**
 * Make a running router see a model just pulled into its folder. llama-server (b12977) reads `--models-dir` only when
 * it starts, so a new folder doesn't show in `/v1/models` until a restart. quail restarts the server only when it is
 * quail's own router on this folder and no model is loaded or loading, so no session loses a model mid-turn; any
 * other case is reported for the user to restart it. Nothing running needs nothing: the next start reads the folder.
 */
export async function routerAfterPull(
  local: LocalServer,
  id: string,
  deps: RouterDeps = defaultRouterDeps(local),
): Promise<RouterAfterPull> {
  const list = await deps.readList(local.port);
  if (!list) return { kind: 'down' };
  if ('single' in list) return { kind: 'foreign' };
  if (list.router.some((e) => e.id === id)) return { kind: 'listed' };
  const busy = list.router.find((e) => e.status?.value === 'loaded' || e.status?.value === 'loading');
  if (busy) return { kind: 'busy', loaded: busy.id };
  const proc = deps.listener(local.port);
  if (!proc || !isOwnRouter(proc.command, local)) return { kind: 'foreign' };
  // A session may have asked for a model while lsof ran: look once more right before stopping.
  const again = await deps.readList(local.port);
  if (!again || 'single' in again) return { kind: 'foreign' };
  const loading = again.router.find((e) => e.status?.value === 'loaded' || e.status?.value === 'loading');
  if (loading) return { kind: 'busy', loaded: loading.id };
  await deps.stop(proc.pid);
  await deps.start();
  return { kind: 'restarted' };
}

/** What to tell the user about the running llama-server after a pull, or undefined when there is nothing to say. */
export function routerNote(r: RouterAfterPull): string | undefined {
  if (r.kind === 'restarted') return 'Restarted llama-server so it lists the new model.';
  if (r.kind === 'busy')
    return `llama-server reads the models folder only when it starts, and it has ${r.loaded} loaded: when no session needs it, run pkill llama-server and quail starts it again with the new model.`;
  if (r.kind === 'foreign')
    return 'llama-server reads the models folder only when it starts: restart the server on the [local] port to see the new model.';
  return undefined;
}

/** Whether a command line is the router quail starts for this folder and port (llamaServerArgv). */
function isOwnRouter(command: string, local: LocalServer): boolean {
  return (
    /(^|\/)llama-server\s/.test(command) &&
    command.includes(`--models-dir ${modelsFolderPath(local)} `) &&
    new RegExp(`\\s--port\\s+${local.port}(\\s|$)`).test(command)
  );
}

function defaultRouterDeps(local: LocalServer): RouterDeps {
  return {
    readList: (port) => readModelList(port),
    listener: (port) => {
      try {
        const opts: ExecFileSyncOptionsWithStringEncoding = {
          encoding: 'utf8',
          timeout: 5000,
          stdio: ['ignore', 'pipe', 'ignore'],
        };
        const pid = Number(
          execFileSync('/usr/sbin/lsof', ['-nP', '-t', `-iTCP:${port}`, '-sTCP:LISTEN'], opts).split('\n')[0],
        );
        if (!Number.isInteger(pid) || pid <= 0) return undefined;
        return { pid, command: execFileSync('/bin/ps', ['-o', 'command=', '-p', String(pid)], opts).trim() };
      } catch {
        return undefined;
      }
    },
    stop: async (pid) => {
      process.kill(pid, 'SIGTERM');
      for (let i = 0; i < 50; i++) {
        if ((await llamaHealth(local.port, 500)) === 'down') return;
        await new Promise((r) => setTimeout(r, 200));
      }
      throw new Error(`llama-server on port ${local.port} didn't stop: stop it with pkill llama-server`);
    },
    start: () => ensureLlamaServer(local),
  };
}

/**
 * The quant to pull: the named one (case ignored), otherwise Q4_K_M. Throws with the repo's quants and their sizes
 * when the name is unknown, or when none was named and the repo has no complete Q4_K_M, so the next command can name
 * one.
 */
export function pickQuant(quants: HfQuant[], name?: string): HfQuant {
  if (quants.length === 0) throw new Error('This repo has no GGUF model files to pull');
  if (name) {
    const hit = quants.find((q) => q.name.toLowerCase() === name.toLowerCase());
    if (hit) return hit;
    throw new Error(`No quant ${name} in this repo. It has:\n${quantList(quants)}`);
  }
  const preferred = quants.find((q) => q.name === DEFAULT_QUANT && q.complete);
  if (preferred) return preferred;
  throw new Error(`This repo has no ${DEFAULT_QUANT}: name the quant to pull. It has:\n${quantList(quants)}`);
}

/**
 * The projector to download with --vision. Repos usually offer F16 and sometimes F32 or BF16 of the same projector;
 * F16 is what llama.cpp's converter writes by default, runs on Metal everywhere, and is half the size of F32 for no
 * visible difference, so it wins. Otherwise the first, as the repo lists it.
 */
function pickProjector(projectors: HfFile[]): HfFile | undefined {
  return projectors.find((p) => parseQuantName(p.path) === 'F16') ?? projectors[0];
}

/**
 * One progress line: `Q4_K_M  ▕██████░░░░▏ 61% · 13.2/21.7 GB · 48 MB/s · 3 min left`, with `file 2 of 3` after the
 * sizes when the quant is split. Pure, so the CLI only decides when to redraw.
 */
export function pullLine(p: PullProgress): string {
  const parts: string[] = [];
  if (p.total) {
    const ratio = Math.min(1, p.done / p.total);
    const filled = Math.floor(ratio * 10);
    parts.push(`${p.quant}  ▕${'█'.repeat(filled)}${'░'.repeat(10 - filled)}▏ ${Math.round(ratio * 100)}%`);
    parts.push(sizes(p.done, p.total));
  } else {
    parts.push(`${p.quant}  ${p.done >= 1e9 ? gb(p.done) : `${Math.round(p.done / 1e6)} MB`}`);
  }
  if (p.fileCount > 1) parts.push(`file ${p.fileIndex} of ${p.fileCount}`);
  if (p.bytesPerSec > 0) parts.push(speed(p.bytesPerSec));
  if (p.etaSec !== undefined) parts.push(`${duration(p.etaSec)} left`);
  return parts.join(' · ');
}

function sizes(done: number, total: number): string {
  if (total >= 1e9) return `${(done / 1e9).toFixed(1)}/${(total / 1e9).toFixed(1)} GB`;
  return `${Math.round(done / 1e6)}/${Math.round(total / 1e6)} MB`;
}

function speed(bytesPerSec: number): string {
  return bytesPerSec >= 1e6 ? `${Math.round(bytesPerSec / 1e6)} MB/s` : `${Math.round(bytesPerSec / 1e3)} KB/s`;
}

function duration(sec: number): string {
  if (sec < 60) return `${Math.max(1, Math.round(sec))} s`;
  if (sec < 3600) return `${Math.round(sec / 60)} min`;
  const h = Math.floor(sec / 3600);
  return `${h} h ${Math.round((sec - h * 3600) / 60)} min`;
}

function quantList(quants: HfQuant[]): string {
  return quants
    .map((q) => `  ${q.name} ${q.size === undefined ? 'size unknown' : gb(q.size)}${q.complete ? '' : ' (incomplete)'}`)
    .join('\n');
}

interface Planned {
  file: HfFile;
  dest: string;
}

/**
 * Fails when the quant's folder already holds a model GGUF that isn't one of this pull's files: the router runs the
 * first GGUF in a folder, so a second model there would make the id ambiguous.
 */
async function refuseOtherModels(dir: string, plan: Planned[]): Promise<void> {
  const ours = new Set(plan.map((p) => baseName(p.dest)));
  const other = (await readdir(dir)).find((f) => /\.gguf$/i.test(f) && !/mmproj/i.test(f) && !ours.has(f));
  if (other)
    throw new Error(`${dir} already holds ${other}, which isn't part of this quant: move it out, then pull again`);
}

/** Fails before any download when the bytes still to fetch (parts on disk counted as fetched) exceed the free space. */
async function checkFreeSpace(dir: string, plan: Planned[], statFs: StatFs): Promise<void> {
  let need = 0;
  for (const { file, dest } of plan) {
    if (file.size === undefined) continue;
    if ((await sizeOf(dest)) === file.size) continue;
    need += Math.max(0, file.size - ((await sizeOf(`${dest}.part`)) ?? 0));
  }
  const s = await statFs(dir);
  const free = Number(s.bavail) * Number(s.bsize);
  if (need > free)
    throw new Error(`Not enough disk space: the download needs ${gb(need)} and ${dir} has ${gb(free)} free`);
}

/** Tracks bytes across the files of one pull and reports them. */
class Progress {
  private readonly started = Date.now();
  private readonly total: number | undefined;
  private fetched = 0;
  private before = 0;
  private current = 0;
  private index = 0;

  constructor(
    private readonly quant: string,
    private readonly plan: Planned[],
    private readonly onProgress?: (p: PullProgress) => void,
  ) {
    const sizes = plan.map((p) => p.file.size);
    this.total = sizes.every((s) => s !== undefined) ? sizes.reduce((a, b) => a + b, 0) : undefined;
  }

  startFile(i: number) {
    this.before = this.plan.slice(0, i).reduce((a, p) => a + (p.file.size ?? 0), 0);
    this.current = 0;
    this.index = i;
  }

  /** The current file now holds `bytes` on disk; `fresh` of them arrived in this run. */
  set(bytes: number, fresh = 0) {
    this.current = bytes;
    this.fetched += fresh;
    this.report();
  }

  private report() {
    if (!this.onProgress) return;
    const done = this.before + this.current;
    const secs = (Date.now() - this.started) / 1000;
    const bytesPerSec = secs > 0 ? this.fetched / secs : 0;
    this.onProgress({
      quant: this.quant,
      file: baseName(this.plan[this.index].file.path),
      fileIndex: this.index + 1,
      fileCount: this.plan.length,
      done,
      total: this.total,
      bytesPerSec,
      etaSec: this.total !== undefined && bytesPerSec > 0 ? (this.total - done) / bytesPerSec : undefined,
    });
  }
}

/**
 * Bring one file to `<dest>.part`, checked: resolves true when the part is ready to be renamed to `dest`, false when
 * `dest` is already there and matches. The rename is the caller's, once every file of the pull is checked.
 */
async function fetchFile(url: string, file: HfFile, dest: string, progress: Progress, opts: PullOptions) {
  if (await matches(dest, file, opts.signal)) {
    progress.set(file.size ?? 0);
    return false;
  }
  const part = `${dest}.part`;
  // A part that is a link could point anywhere: drop it (the link, not what it points at) and fetch afresh.
  if ((await lstat(part).catch(() => undefined))?.isSymbolicLink()) await rm(part);
  // A second pass is for a server that refuses the resume (416): the part is dropped and fetched whole.
  for (let attempt = 0; attempt < 2; attempt++) {
    let offset = (await sizeOf(part)) ?? 0;
    if (file.size !== undefined && offset > file.size) {
      await rm(part, { force: true });
      offset = 0;
    }
    let hash = createHash('sha256');
    if (offset > 0) await hashFile(part, hash, opts.signal);
    progress.set(offset);
    if (file.size === undefined || offset < file.size) {
      const fetched = await download(url, part, offset, hash, progress, opts);
      if (fetched === 'refused') {
        await rm(part, { force: true });
        continue;
      }
      hash = fetched;
    }
    await verify(part, file, hash.digest('hex'), baseName(file.path));
    return true;
  }
  throw new Error(`Hugging Face wouldn't resume ${baseName(file.path)}: run quail pull again`);
}

/**
 * Stream `url` into `part`, from `offset` when there is one, and return the hash of the whole part. A 206 appends to
 * `prior` (the hash of what the part already held); a 200 to a Range request means the server sends the whole file,
 * so the part and the hash start over. Returns 'refused' on a 416 or a mismatched Content-Range, which the caller
 * retries from zero.
 */
async function download(
  url: string,
  part: string,
  offset: number,
  prior: Hash,
  progress: Progress,
  opts: PullOptions,
): Promise<Hash | 'refused'> {
  const stall = new AbortController();
  const stallMs = opts.stallMs ?? DEFAULT_STALL_MS;
  let timer = setTimeout(() => stall.abort(), stallMs);
  const kick = () => {
    clearTimeout(timer);
    timer = setTimeout(() => stall.abort(), stallMs);
  };
  const signal = opts.signal ? AbortSignal.any([opts.signal, stall.signal]) : stall.signal;
  const headers: Record<string, string> = { 'User-Agent': USER_AGENT };
  const token = process.env.HF_TOKEN;
  if (token) headers.Authorization = `Bearer ${token}`;
  if (offset > 0) headers.Range = `bytes=${offset}-`;
  const name = baseName(part.replace(/\.part$/, ''));
  try {
    let res: IncomingMessage;
    try {
      res = await getFollowing(url, headers, signal).catch((err) =>
        // A kept-alive connection closed under us: the GET is safe to send once more.
        closedSocket(err) && !signal.aborted ? getFollowing(url, headers, signal) : Promise.reject(err),
      );
    } catch (err) {
      throw downloadError(err, opts, stall.signal, stallMs);
    }
    const status = res.statusCode ?? 0;
    if (status === 416) {
      res.destroy();
      return 'refused';
    }
    if (status < 200 || status >= 300) {
      res.destroy();
      throw httpError(status, name);
    }
    let written = offset;
    let hash = prior;
    if (status === 206) {
      const start = /^bytes (\d+)-/.exec(String(res.headers['content-range'] ?? ''));
      if (!start || Number(start[1]) !== offset) {
        res.destroy();
        return 'refused';
      }
    } else if (offset > 0) {
      // A 200 is the whole file from byte 0: what the part held is replaced, and hashed again as it arrives.
      written = 0;
      hash = createHash('sha256');
    }
    // O_NOFOLLOW: a link planted at the part's name since the check above fails the open rather than being written through.
    const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW;
    const fh = await open(part, flags | (written > 0 ? constants.O_APPEND : constants.O_TRUNC), 0o644);
    // Socket chunks are ~16-64 KB; one write per chunk is a syscall and an await each, so they are gathered first.
    let batch: Buffer[] = [];
    let batched = 0;
    const flush = async () => {
      if (batched === 0) return;
      const buf = batch.length === 1 ? batch[0] : Buffer.concat(batch, batched);
      batch = [];
      batched = 0;
      await fh.write(buf);
    };
    try {
      try {
        for await (const chunk of res as AsyncIterable<Buffer>) {
          kick();
          hash.update(chunk);
          batch.push(chunk);
          batched += chunk.byteLength;
          written += chunk.byteLength;
          if (batched >= WRITE_BATCH) await flush();
          progress.set(written, chunk.byteLength);
        }
        if (!res.complete) throw new Error('the connection closed before the file was complete');
      } catch (err) {
        throw downloadError(err, opts, stall.signal, stallMs);
      } finally {
        // What arrived is kept, so the next pull resumes from it; the hash already covers it.
        await flush();
      }
    } finally {
      await fh.close();
    }
    return hash;
  } finally {
    clearTimeout(timer);
  }
}

/** Bytes gathered before one write to the part. */
const WRITE_BATCH = 4 * 2 ** 20;
/** The Hub redirects once to its CDN; more than this is a loop. */
const MAX_REDIRECTS = 5;

/**
 * GET `url` with node:http(s), following redirects, and resolve to the response once its headers arrive. Not
 * `fetch`: measured from the 48 GB Mac against Hugging Face's CDN (us.aws.cdn.hf.co), Node 26's fetch read about
 * 5 MB/s on one connection where node:https and curl both read 70-80 MB/s. Authorization is dropped on a redirect to
 * another origin, as fetch does, so HF_TOKEN stays on the Hub and never reaches the CDN.
 */
function getFollowing(url: string, headers: Record<string, string>, signal: AbortSignal): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const go = (target: URL, hdrs: Record<string, string>, hops: number) => {
      const get = target.protocol === 'https:' ? httpsGet : httpGet;
      const req = get(target, { headers: hdrs, signal }, (res) => {
        const status = res.statusCode ?? 0;
        const location = res.headers.location;
        if (status < 300 || status >= 400 || status === 304 || !location) return resolve(res);
        res.resume();
        if (hops >= MAX_REDIRECTS) return reject(new Error('Hugging Face redirected too many times'));
        const next = new URL(location, target);
        if (next.protocol !== 'https:' && next.protocol !== 'http:')
          return reject(new Error(`Hugging Face redirected to an unsupported address: ${next.protocol}`));
        const { Authorization: _, ...rest } = hdrs;
        go(next, next.origin === target.origin ? hdrs : rest, hops + 1);
      });
      req.on('error', reject);
    };
    go(new URL(url), headers, 0);
  });
}

/** Whether a request failed because a kept-alive socket was closed under it, rather than a timeout or a refusal. */
function closedSocket(err: unknown): boolean {
  const e = err as { code?: string; message?: string };
  return e.code === 'ECONNRESET' || /socket hang up|other side closed/i.test(e.message ?? '');
}

/** Throws, after deleting the part, when the part's size or sha256 isn't what the Hub lists. */
async function verify(part: string, file: HfFile, digest: string, name: string) {
  const size = (await sizeOf(part)) ?? 0;
  if (file.size !== undefined && size !== file.size) {
    await rm(part, { force: true });
    throw new Error(`${name} came out ${size} bytes instead of ${file.size}: it was deleted, run quail pull again`);
  }
  if (file.sha256 && digest !== file.sha256.toLowerCase()) {
    await rm(part, { force: true });
    throw new Error(`${name} didn't match its checksum from Hugging Face: it was deleted, run quail pull again`);
  }
}

/** Whether `dest` already holds the file: the right size, and the right sha256 when the Hub gives one. */
async function matches(dest: string, file: HfFile, signal?: AbortSignal): Promise<boolean> {
  const size = await sizeOf(dest);
  if (size === undefined || (file.size !== undefined && size !== file.size)) return false;
  if (!file.sha256) return true;
  const hash = createHash('sha256');
  await hashFile(dest, hash, signal);
  return hash.digest('hex') === file.sha256.toLowerCase();
}

/** Hash a file already on disk; tens of GB take a while, so ctrl+c is checked between chunks. */
async function hashFile(path: string, hash: Hash, signal?: AbortSignal) {
  for await (const chunk of createReadStream(path)) {
    signal?.throwIfAborted();
    hash.update(chunk as Buffer);
  }
}

async function sizeOf(path: string): Promise<number | undefined> {
  try {
    return (await stat(path)).size;
  } catch {
    return undefined;
  }
}

function downloadUrl(base: string, repo: string, path: string): string {
  const enc = (p: string) => p.split('/').map(encodeURIComponent).join('/');
  return `${base}/${enc(repo)}/resolve/main/${enc(path)}`;
}

/** A dropped or stalled download in plain English; the caller's own abort passes through unchanged. */
function downloadError(err: unknown, opts: PullOptions, stalled: AbortSignal, stallMs: number): unknown {
  if (opts.signal?.aborted) return err;
  if (stalled.aborted)
    return new Error(`The download stalled: nothing arrived for ${stallMs / 1000} s. Run quail pull again to resume`);
  const e = err as Error & { cause?: Error };
  return new Error(`The download failed: ${e.cause?.message ?? e.message}. Run quail pull again to resume`);
}

function httpError(status: number, name: string): Error {
  if (status === 401 || status === 403) {
    if (process.env.HF_TOKEN)
      return new Error(`Hugging Face refused HF_TOKEN for ${name}: check the token can read it`);
    return new Error(`Hugging Face says ${name} needs a token: accept the model's terms and set HF_TOKEN`);
  }
  if (status === 404) return new Error(`${name} is no longer on Hugging Face`);
  if (status === 429) return new Error('Hugging Face is limiting requests: wait a minute and run quail pull again');
  return new Error(`Hugging Face answered HTTP ${status} for ${name}: run quail pull again later`);
}

function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}
