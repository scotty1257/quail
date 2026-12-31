import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Config } from '../config';
import { expandHome } from '../models/llamastart';
import { unlessStopped } from '../util/unlessstopped';
import { type Build, QUICK_ADDON } from './request';
import {
  type Answer,
  contentOf,
  GUIDE,
  notStarted,
  RunningServer,
  type ServerProcess,
  type SpawnServer,
  send,
  spawnServer,
  takesConnections,
} from './serverprocess';

/**
 * stable-diffusion.cpp's `sd-server`, which draws the pictures: a child of the quail that draws, started with the first
 * picture and stopped some time after the last. It listens on a unix socket in a folder that only the owner can open, so
 * there is no port that a web page or another user of the Mac could reach.
 */

export type ImagesConfig = Config['images'];

/** Whether pictures are drawn on this computer. Where they are, none is ever made by OpenRouter instead. */
export const drawsHere = (config: Config, platform: NodeJS.Platform = process.platform): boolean =>
  config.images.local && platform === 'darwin';

/** A path from the settings, from the root: `~` is the home folder, and so is the base of a relative one. */
function wholePath(path: string): string {
  const expanded = expandHome(path);
  return isAbsolute(expanded) ? expanded : join(homedir(), expanded);
}

/** The program and the files of the model, with the `build` that draws. */
function partsOf({ server, model }: ImagesConfig, build: Build = 'Q8_0') {
  const inModel = (name: string) => join(wholePath(model), name);
  return {
    server: wholePath(server),
    diffusion: inModel(`diffusion-${build}.gguf`),
    vae: inModel('vae.safetensors'),
    textEncoder: inModel('text-encoder-Q8_0.gguf'),
    vision: inModel('vision-F16.gguf'),
    addons: inModel('loras'),
    quickAddon: inModel(join('loras', QUICK_ADDON)),
  };
}

/** The files a drawing with `build` needs that are not there, by their whole paths. */
export function missingParts(images: ImagesConfig, build?: Build): string[] {
  const { addons: _, ...files } = partsOf(images, build);
  return Object.values(files).filter((path) => !existsSync(path));
}

/**
 * With `te=disk,vae=disk` the text encoder leaves memory once it has read the prompt, and the residency limit unloads
 * the rest 10 s after a picture. That is what lets the chat model stay loaded; without it the second picture failed for
 * memory (the hand trial in docs/superpowers/specs/2026-12-29-local-pictures-design.md).
 */
function serverArgs(images: ImagesConfig, build: Build, socketPath: string): string[] {
  const parts = partsOf(images, build);
  return [
    ...['-l', socketPath],
    ...['--diffusion-model', parts.diffusion],
    ...['--vae', parts.vae],
    ...['--llm', parts.textEncoder],
    ...['--llm_vision', parts.vision],
    ...['--lora-model-dir', parts.addons],
    ...['--params-backend', 'te=disk,vae=disk'],
    ...['--weight-residency-ttl', '10'],
    '--mmap',
    ...['--log-level', 'info'],
  ];
}

/** All the server gets of quail's environment, which holds keys. */
function serverEnvironment(): NodeJS.ProcessEnv {
  const { PATH, HOME, TMPDIR } = process.env;
  return Object.fromEntries(Object.entries({ PATH, HOME, TMPDIR }).filter(([, value]) => value !== undefined));
}

/** macOS takes no socket path of 104 bytes or more. */
const MAX_SOCKET_PATH = 103;
const SOCKET = 's.sock';

/** A new folder for the socket, 0700 as mkdtemp makes it. In /tmp where the path of the temp folder is too long. */
function makeSocketFolder(): string {
  const start = join(tmpdir(), 'quail-draw-');
  const fits = Buffer.byteLength(join(`${start}XXXXXX`, SOCKET)) <= MAX_SOCKET_PATH;
  return mkdtempSync(fits ? start : '/tmp/quail-draw-');
}

/** A server that was just killed may still write there: its end calls this again. */
function removeFolder(folder: string): void {
  try {
    rmSync(folder, { recursive: true, force: true });
  } catch {}
}

/** The error of a drawing that was stopped. */
export const stopped = () => new DOMException('The drawing was stopped.', 'AbortError');

/** The servers that run now, so that none outlives quail. */
const running = new Set<ImageServer>();
process.once('exit', () => {
  for (const server of running) server.stop();
});

/** A server with the folder of its socket, and the settings and build it was started with. */
type Started = RunningServer & { folder: string; startedWith: string };

const startKey = ({ server, model }: ImagesConfig, build: Build) => JSON.stringify([server, model, build]);

const IDLE_MS = 10 * 60_000;
/** How long a connection that broke may take to turn out to be the server's end. */
const END_NOTICE_MS = 1000;
const JOBS = '/sdcpp/v1/jobs/';

/** The one server of a process: started with the first request, and again with the next one after it ended. */
export class ImageServer {
  /** How often a drawing asks how far it is. */
  readonly pollMs: number;
  private readonly images: () => ImagesConfig;
  private readonly spawn: SpawnServer;
  private readonly idleMs: number;
  private child?: Started;
  private idle?: NodeJS.Timeout;
  /** Why the last server ended, for a job that was its own. */
  private lastEnd = 'The picture server is not running. Try again.';

  constructor(o: { images: () => ImagesConfig; spawn?: SpawnServer; idleMs?: number; pollMs?: number }) {
    this.images = o.images;
    this.spawn = o.spawn ?? spawnServer;
    this.idleMs = o.idleMs ?? IDLE_MS;
    this.pollMs = o.pollMs ?? 500;
  }

  /**
   * What the server answers. Throws an AbortError when `signal` stops it, and otherwise an error for the owner to read,
   * which never holds the words of the drawing. A new drawing says which `build` it needs: a server with the other one is
   * ended first, since both at once would not fit in memory.
   */
  async request(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    build: Build = 'Q8_0',
  ): Promise<unknown> {
    if (signal?.aborted) throw stopped();
    const child = this.childFor(path, build);
    const { prompt } = (body ?? {}) as { prompt?: unknown };
    if (typeof prompt === 'string') child.takesOn(prompt);
    clearTimeout(this.idle);
    child.asked += 1;
    try {
      if (!child.isReady) await (signal ? unlessStopped(signal, () => child.ready) : child.ready);
      if (signal?.aborted) throw stopped();
      return contentOf(await this.answerOf(child, method, path, body, signal), child.prompt);
    } finally {
      child.asked -= 1;
      this.stopWhenIdle(child);
    }
  }

  /** Whether there is a server, as far as quail knows. */
  get isRunning(): boolean {
    return this.child !== undefined;
  }

  /** Ends the server now, whatever it does, and removes its folder. The next request starts another. */
  stop(): void {
    if (this.child) this.drop(this.child);
  }

  /** The server for a request to `path`. A job is known only to the server that took it, so none is started for one. */
  private childFor(path: string, build: Build): Started {
    if (path.startsWith(JOBS)) {
      if (!this.child) throw new Error(this.lastEnd);
      return this.child;
    }
    const images = this.images();
    if (this.child && this.child.startedWith !== startKey(images, build)) this.stop();
    this.child ??= this.start(images, build);
    return this.child;
  }

  private start(images: ImagesConfig, build: Build): Started {
    const [missing] = missingParts(images, build);
    if (missing) {
      const what = build === 'BF16' ? "quail can't draw at Max yet" : "quail can't draw yet";
      throw new Error(`${what}: ${missing} is missing. ${GUIDE}.`);
    }
    const folder = makeSocketFolder();
    const socketPath = join(folder, SOCKET);
    const env = serverEnvironment();
    // It runs in its own folder: it makes some for its output where it is started.
    let process: ServerProcess;
    try {
      process = this.spawn(partsOf(images).server, serverArgs(images, build, socketPath), { env, cwd: folder });
    } catch (e) {
      // Some reasons not to start a program are thrown at once, such as a file that is only half there.
      removeFolder(folder);
      throw new Error(notStarted((e as NodeJS.ErrnoException).code ?? (e as Error).message));
    }
    const child: Started = Object.assign(new RunningServer(process, socketPath), {
      folder,
      startedWith: startKey(images, build),
    });
    void child.closed.then(() => {
      this.lastEnd = child.whyEnded();
      this.letGo(child);
    });
    // One that takes too long would otherwise stay, and every later drawing would wait for it.
    child.ready.catch(() => this.drop(child));
    running.add(this);
    return child;
  }

  /** Ends `child`, unless it has ended, and forgets it. */
  private drop(child: Started): void {
    if (!child.isClosed) child.kill();
    this.letGo(child);
  }

  private letGo(child: Started): void {
    removeFolder(child.folder);
    if (this.child !== child) return;
    clearTimeout(this.idle);
    this.child = undefined;
    running.delete(this);
  }

  private async answerOf(
    child: Started,
    method: 'GET' | 'POST',
    path: string,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<Answer> {
    try {
      return await send(child.socketPath, method, path, body, signal);
    } catch (e) {
      if (signal?.aborted) throw stopped();
      if (!child.isStopped) await Promise.race([child.closed, delay(END_NOTICE_MS)]);
      if (child.isStopped || child.isClosed) throw new Error(child.whyEnded());
      // It may be dying, slowly: the next drawing must not go to it. One that still listens only lost a connection.
      if (!(await takesConnections(child.socketPath))) this.drop(child);
      const reason = (e as NodeJS.ErrnoException).code ?? (e as Error).message;
      throw new Error(`The picture server did not answer (${reason}). Try again.`);
    }
  }

  private stopWhenIdle(child: Started): void {
    if (this.child !== child || child.asked > 0) return;
    clearTimeout(this.idle);
    this.idle = setTimeout(() => this.stop(), this.idleMs);
    this.idle.unref?.();
  }
}
