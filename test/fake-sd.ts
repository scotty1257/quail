import { EventEmitter } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { ImageServer, type ImagesConfig } from '../src/images/server';
import type { ServerProcess, SpawnServer } from '../src/images/serverprocess';
import { tempDir } from './helpers';
import { png } from './picture-files';

/** What a job says when it is asked about: the fields of the real server's answer that quail reads. */
export interface Frame {
  status?: 'queued' | 'generating' | 'completed' | 'failed' | 'cancelled';
  stage?: string;
  completed?: number | null;
  total?: number | null;
  elapsedMs?: number;
  preview?: Buffer;
  image?: Buffer;
  error?: string;
}

/** The picture a job gives unless the test names another. */
export const DRAWN = png(8, 6);
export const PREVIEW = png(2, 2);

const step = (completed: number, elapsedMs: number): Frame => ({
  stage: 'sampling',
  completed,
  total: 8,
  elapsedMs,
  preview: PREVIEW,
});

/** A drawing in the order of the hand trial. Each look at the job shows the next frame, and the last one stays. */
export const DRAWING: Frame[] = [
  { status: 'queued', stage: 'queued', elapsedMs: 0 },
  { stage: 'loading', completed: 37, total: 397, elapsedMs: 1000 },
  { stage: 'conditioning', elapsedMs: 5000 },
  step(1, 14_000),
  step(2, 20_000),
  step(3, 26_000),
  step(7, 50_000),
  { stage: 'vae_decode', elapsedMs: 58_000 },
  { stage: 'tiling', completed: 4, total: 9, elapsedMs: 61_000 },
  { status: 'completed', stage: 'encoding', completed: 1, total: 1, elapsedMs: 65_000, image: DRAWN },
];

/** One that stays at step 3 until it is stopped. */
export const ENDLESS: Frame[] = DRAWING.slice(0, 6);

interface FakeJob {
  frames: Frame[];
  looks: number;
  isCancelled: boolean;
}

/**
 * Stands in for stable-diffusion.cpp's `sd-server`: hand its `spawn` to an ImageServer, and each child it "starts" is
 * an http server on the unix socket that `-l` names. What a job shows goes by how often it was asked about and never by
 * the clock, so that a slow machine doesn't change a test.
 */
export class FakeSd {
  /** What each start was given. */
  starts: { command: string; args: string[]; env: NodeJS.ProcessEnv; cwd: string }[] = [];
  /** The bodies of the drawings asked for, as they arrived. */
  rawBodies: string[] = [];
  /** `POST /sdcpp/v1/img_gen`, in order. */
  requests: string[] = [];
  children: FakeChild[] = [];
  /** The frames of the next jobs, one list for each; DRAWING when there is none left. */
  drawings: Frame[][] = [];
  /** How long a child takes before its socket is there. */
  startDelayMs = 0;
  /** A child that ends as it starts, with this as its last words. */
  failsToStart?: string;
  ignoresCancel = false;
  /** Answers the next drawing asked for with this status and message, and takes no job. */
  refusal?: { status: number; message: string };
  /** Never answers a request for a drawing. */
  isMute = false;
  /** How long after its end a child is known to have ended: a starved system is slow to say so. */
  closeDelayMs = 0;
  /** What the child answers to a look at a job in place of how the job is, when this gives something. */
  badLook?: (looks: number) => { status: number; text: string } | 'hangs up' | undefined;
  /** Called with each look at a job, before it is answered. */
  onLook?: (looks: number) => void;

  get bodies(): Record<string, unknown>[] {
    return this.rawBodies.map((body) => JSON.parse(body));
  }

  /** The child that runs now. */
  get child(): FakeChild {
    const child = this.children.at(-1);
    if (!child) throw new Error('nothing was started');
    return child;
  }

  spawn: SpawnServer = (command, args, { env, cwd }) => {
    this.starts.push({ command, args, env, cwd });
    const child = new FakeChild(this, args[args.indexOf('-l') + 1]);
    this.children.push(child);
    return child;
  };
}

/** One child that was started: it says what the real one would, and dies when it is told to. */
export class FakeChild extends EventEmitter implements ServerProcess {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly socketPath: string;
  isGone = false;
  private readonly http: Server;
  private readonly jobs = new Map<string, FakeJob>();

  constructor(
    private readonly sd: FakeSd,
    socketPath: string,
  ) {
    super();
    this.socketPath = socketPath;
    this.http = createServer((req, res) => void this.answer(req, res));
    this.http.on('error', (e) => this.die(e.message));
    setTimeout(() => {
      if (sd.failsToStart !== undefined) this.die(sd.failsToStart);
      else if (!this.isGone) this.http.listen(socketPath);
    }, sd.startDelayMs).unref();
  }

  unref(): void {}

  kill(): boolean {
    this.end(null, 'SIGKILL');
    return true;
  }

  /** Ends by itself with `lastWords`, as a program does that got no memory. */
  die(lastWords: string): void {
    this.stderr.write(`[I] sampling started\n${lastWords}\n`);
    this.end(null, 'SIGABRT');
  }

  private end(code: number | null, signal: NodeJS.Signals): void {
    if (this.isGone) return;
    this.isGone = true;
    this.http.close();
    this.http.closeAllConnections();
    this.stdout.end();
    this.stderr.end();
    setTimeout(() => {
      this.emit('exit', code, signal);
      this.emit('close', code, signal);
    }, this.sd.closeDelayMs);
  }

  private async answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = `${req.method} ${req.url}`;
    this.sd.requests.push(request);
    const say = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (request === 'GET /sdcpp/v1/capabilities') return say(200, { supported_modes: ['img_gen'] });
    if (request === 'POST /sdcpp/v1/img_gen') return this.take(Buffer.concat(chunks).toString('utf8'), say);
    const [, id, cancel] = /^\/sdcpp\/v1\/jobs\/([^/]+)(\/cancel)?$/.exec(req.url ?? '') ?? [];
    const job = this.jobs.get(id ?? '');
    if (!job) return say(404, { error: { message: 'job not found' } });
    if (cancel) {
      if (!this.sd.ignoresCancel) job.isCancelled = true;
      return say(200, { id, status: 'generating', cancel_requested: true });
    }
    job.looks += 1;
    this.sd.onLook?.(job.looks);
    if (this.isGone) return;
    const bad = this.sd.badLook?.(job.looks);
    if (bad === 'hangs up') res.destroy();
    else if (bad) res.writeHead(bad.status).end(bad.text);
    else say(200, shown(id ?? '', job));
  }

  private take(body: string, say: (status: number, body: unknown) => void): void {
    this.sd.rawBodies.push(body);
    const { refusal } = this.sd;
    if (this.sd.isMute) return;
    if (refusal) {
      this.sd.refusal = undefined;
      say(refusal.status, { error: { message: refusal.message } });
      return;
    }
    const id = `job_${this.jobs.size + 1}`;
    this.jobs.set(id, { frames: this.sd.drawings.shift() ?? DRAWING, looks: 0, isCancelled: false });
    say(202, { id, kind: 'img_gen', status: 'queued' });
  }
}

/** A job as GET shows it. */
function shown(id: string, { frames, looks, isCancelled }: FakeJob) {
  const frame = frames[Math.min(looks, frames.length) - 1];
  const status = isCancelled ? 'cancelled' : (frame.status ?? 'generating');
  return {
    id,
    kind: 'img_gen',
    status,
    progress: {
      stage: frame.stage,
      detail: '',
      completed: frame.completed ?? null,
      total: frame.total ?? null,
      elapsed_ms: frame.elapsedMs ?? 0,
    },
    preview: frame.preview ? { step: frame.completed, b64_json: frame.preview.toString('base64') } : null,
    result:
      status === 'completed' && frame.image
        ? { output_format: 'png', images: [{ index: 0, b64_json: frame.image.toString('base64') }] }
        : null,
    error: frame.error ? { code: 'generation_failed', message: frame.error } : null,
  };
}

/** A temp folder with an empty file for each part the image server needs. */
export function imageParts(): ImagesConfig {
  const root = tempDir('sd-parts');
  const model = join(root, 'model');
  const server = join(root, 'sd-server');
  const names = ['diffusion-Q8_0.gguf', 'vae.safetensors', 'text-encoder-Q8_0.gguf', 'vision-F16.gguf'];
  for (const file of [server, ...[...names, 'loras/turbo-8step.safetensors'].map((name) => join(model, name))]) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '');
  }
  return { local: true, server, model };
}

/** An ImageServer whose children are `sd`'s, and which is asked about a drawing without a wait. */
export const fakeImageServer = (sd: FakeSd, images = imageParts(), idleMs?: number): ImageServer =>
  new ImageServer({ images: () => images, spawn: sd.spawn, idleMs, pollMs: 2 });
