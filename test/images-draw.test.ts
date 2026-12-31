import { existsSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULTS, readConfig } from '../src/config';
import { CONFIG_FIELDS, parseFieldInput } from '../src/config/fields';
import { drawPicture, type Progress, readySource } from '../src/images/draw';
import { lastReason } from '../src/images/quotes';
import { type Ask, pictureSize, requestBody, sizeFor } from '../src/images/request';
import { drawsHere, ImageServer, missingParts } from '../src/images/server';
import { MAX_TOOL_IMAGE_BYTES } from '../src/tools/toolimages';
import { convertPictureAsync } from '../src/util/convertpicture';
import { DRAWING, DRAWN, ENDLESS, FakeSd, type Frame, fakeImageServer, imageParts, PREVIEW } from './fake-sd';
import { tempDir } from './helpers';
import { greyJpeg, png, WEBP } from './picture-files';

vi.mock('../src/util/convertpicture', () => ({ convertPictureAsync: vi.fn() }));

const PROMPT = '--x "é"\n🦉 @no';
const NEVER = new AbortController().signal;
const ask = (over: Partial<Ask> = {}): Ask => ({ prompt: PROMPT, shape: 'square', quality: 'quick', seed: 7, ...over });

/** A JPEG with `segment` after its start: an EXIF one, say. */
const jpegWith = (segment: Buffer, jpeg = greyJpeg(40, 24)) =>
  Buffer.concat([jpeg.subarray(0, 2), segment, jpeg.subarray(2)]);
/** The EXIF segment of a phone's photo that lies on its side. */
const ON_ITS_SIDE = Buffer.from(
  // the segment, "Exif", a TIFF header, one entry: the orientation (0x0112), a number, once, 6; no more entries
  ['ffe10022', '457869660000', '49492a0008000000', '0100', '1201', '0300', '01000000', '06000000', '00000000'].join(''),
  'hex',
);

describe('requestBody', () => {
  it('asks for a quick drawing with the add-on, and gives the words as they were typed', () => {
    expect(requestBody(ask(), { width: 1024, height: 1024 })).toEqual({
      prompt: '--x "é"\n🦉 @no',
      negative_prompt: '',
      width: 1024,
      height: 1024,
      seed: 7,
      batch_count: 1,
      embed_image_metadata: false,
      lora: [{ path: 'turbo-8step.safetensors', multiplier: 1 }],
      sample_params: {
        scheduler: 'simple',
        sample_method: 'er_sde',
        sample_steps: 8,
        guidance: { txt_cfg: 1 },
        flow_shift: 2,
      },
      vae_tiling_params: { enabled: true, tile_size_w: 512, tile_size_h: 512, target_overlap: 0.25 },
      preview: 'proj',
      output_format: 'png',
    });
  });

  it('asks for the best one without it, with the picture to edit', () => {
    const source = png(3, 2);
    expect(requestBody(ask({ quality: 'best', source }), { width: 832, height: 1248 })).toEqual({
      prompt: '--x "é"\n🦉 @no',
      negative_prompt: ' ',
      width: 832,
      height: 1248,
      seed: 7,
      batch_count: 1,
      embed_image_metadata: false,
      lora: [],
      sample_params: {
        scheduler: 'simple',
        sample_method: 'er_sde',
        sample_steps: 35,
        guidance: { txt_cfg: 5 },
        flow_shift: 2,
      },
      ref_images: [source.toString('base64')],
      vae_tiling_params: { enabled: true, tile_size_w: 512, tile_size_h: 512, target_overlap: 0.25 },
      preview: 'proj',
      output_format: 'png',
    });
  });
});

describe('sizeFor', () => {
  it('has a size for each shape', () => {
    expect(sizeFor('square')).toEqual({ width: 1024, height: 1024 });
    expect(sizeFor('portrait')).toEqual({ width: 832, height: 1248 });
    expect(sizeFor('landscape')).toEqual({ width: 1248, height: 832 });
  });

  it('keeps the proportions of a picture to edit, whatever the shape', () => {
    expect(sizeFor('portrait', { width: 4032, height: 3024 })).toEqual({ width: 1184, height: 896 });
    const wide = sizeFor('square', { width: 3000, height: 1000 });
    expect([wide.width % 32, wide.height % 32]).toEqual([0, 0]);
    expect(Math.abs((wide.width * wide.height) / 1024 ** 2 - 1)).toBeLessThan(0.1);
  });

  it('has more points when more are asked for, for a new picture and an edit', () => {
    expect(sizeFor('square', undefined, 2)).toEqual({ width: 1440, height: 1440 });
    expect(sizeFor('square', undefined, 4)).toEqual({ width: 2048, height: 2048 });
    expect(sizeFor('portrait', undefined, 4)).toEqual({ width: 1664, height: 2496 });
    const edit = sizeFor('square', { width: 4032, height: 3024 }, 4);
    expect([edit.width % 32, edit.height % 32]).toEqual([0, 0]);
    expect(Math.abs((edit.width * edit.height) / 2048 ** 2 - 1)).toBeLessThan(0.05);
  });

  it('has no side below 256 for a very narrow one', () => {
    const narrow = sizeFor('square', { width: 40, height: 4000 });
    expect(Math.min(narrow.width, narrow.height)).toBe(256);
    expect(narrow.height % 32).toBe(0);
  });
});

describe('pictureSize', () => {
  it('reads it from the header of a PNG and of a JPEG, baseline or progressive', () => {
    const jpeg = greyJpeg(40, 24);
    const progressive = Buffer.from(jpeg);
    progressive[jpeg.indexOf(Buffer.from([0xff, 0xc0])) + 1] = 0xc2;
    expect(pictureSize(png(5, 9))).toEqual({ width: 5, height: 9 });
    expect(pictureSize(jpeg)).toEqual({ width: 40, height: 24 });
    expect(pictureSize(progressive)).toEqual({ width: 40, height: 24 });
    expect(pictureSize(jpegWith(ON_ITS_SIDE))).toEqual({ width: 40, height: 24 });
  });

  it('has none for a file that was cut short, or that is neither', () => {
    expect(pictureSize(png(5, 9).subarray(0, 20))).toBeUndefined();
    expect(pictureSize(greyJpeg(40, 24).subarray(0, 76))).toBeUndefined();
    expect(pictureSize(Buffer.from('some text that is long enough to hold a header'))).toBeUndefined();
    expect(pictureSize(Buffer.alloc(0))).toBeUndefined();
  });
});

describe('readySource', () => {
  const converter = vi.mocked(convertPictureAsync);
  beforeEach(() => converter.mockReset());

  it('gives an upright PNG or JPEG as it is', async () => {
    for (const picture of [png(5, 9), greyJpeg(40, 24)]) expect(await readySource(picture, NEVER)).toBe(picture);
    expect(converter).not.toHaveBeenCalled();
  });

  it("turns a phone's photo that lies on its side, and converts what the model can't read", async () => {
    const made = greyJpeg(24, 40);
    converter.mockResolvedValue(made);
    for (const picture of [jpegWith(ON_ITS_SIDE), WEBP]) {
      expect(await readySource(picture, NEVER)).toBe(made);
      expect(converter).toHaveBeenLastCalledWith(picture, NEVER);
    }
  });

  it('says so when it is no picture, or only part of one', async () => {
    const sentence = 'That file is not a picture quail can read.';
    await expect(readySource(Buffer.from('a letter'), NEVER)).rejects.toThrow(sentence);
    await expect(readySource(png(50, 90).subarray(0, 200), NEVER)).rejects.toThrow(sentence);
  });
});

describe('the settings', () => {
  it('draw here on a Mac unless they say not to', () => {
    expect(drawsHere(DEFAULTS, 'darwin')).toBe(true);
    expect(drawsHere(DEFAULTS, 'linux')).toBe(false);
    expect(drawsHere({ ...DEFAULTS, images: { ...DEFAULTS.images, local: false } }, 'darwin')).toBe(false);
    expect(readConfig('/nowhere/config.toml').images).toEqual({
      local: true,
      server: '~/models-image/stable-diffusion.cpp/app/sd-server',
      model: '~/models-image/qwen-image-2.1-omni',
    });
  });

  it('can name no empty path', () => {
    for (const key of ['images.server', 'images.model']) {
      const field = CONFIG_FIELDS.find((f) => f.key === key);
      if (!field) throw new Error(`no field ${key}`);
      expect(parseFieldInput(field, ' ')).toEqual({ ok: false, error: expect.stringMatching(/^Name the .* ~\//) });
    }
  });

  it('name the files that are not there by their whole paths', () => {
    const images = imageParts();
    expect(missingParts(images)).toEqual([]);
    rmSync(join(images.model, 'vae.safetensors'));
    expect(missingParts(images)).toEqual([join(images.model, 'vae.safetensors')]);
    const home = process.env.HOME ?? '';
    expect(missingParts(DEFAULTS.images)[0]).toBe(join(home, 'models-image/stable-diffusion.cpp/app/sd-server'));
    expect(missingParts(DEFAULTS.images)).toHaveLength(6);
  });
});

describe('lastReason', () => {
  const START = 'ggml_metal_device_init: GPU name:   MTL0 (Apple M5 Pro)';
  const NSLOG = '2026-12-29 18:30:57.388 sd-server[3265:787128746] sd.cpp Metal INT8: using TensorOps INT8 x INT8';
  const INFO = '[I] sampling started: method=er_sde, steps=8 --- sampling.cpp:59';
  const BAR = '  |======>           | 1/8 -  11.29s/it - ETA 01:19\u001b[K';

  it.each([
    ['an error', `${INFO}\n[E] ggml: out of memory --- ggml.cpp:12\n${INFO}\n`, 'ggml: out of memory'],
    ['a warning', `[W] low memory\n${BAR}`, 'low memory'],
    ['an error right behind a bar', `${INFO}\n\r${BAR}[E] no buffer --- a.cpp:1\n`, 'no buffer'],
    ['an unmarked line at the end', `${INFO}\nlibc++abi: terminating\n`, 'libc++abi: terminating'],
    ['no unmarked line that it went on after', `sd.cpp Metal INT8: using TensorOps\n${INFO}\n${BAR}`, undefined],
    ['no line of how it starts', `${START}\n`, undefined],
    ['no half of a line that the kept output begins with', `fa_aux' library in 0.016 sec\n${START}\n`, undefined],
    ['no news of Metal in a line of the system log', `${INFO}\n${NSLOG}\n`, undefined],
    ['nothing of nothing', '', undefined],
  ])('gives %s', (_, output, reason) => {
    expect(lastReason(output, 'a teapot')).toBe(reason);
  });
});

describe('drawPicture', () => {
  let sd: FakeSd;
  let server: ImageServer;
  let images: ReturnType<typeof imageParts>;
  let seen: Progress[];

  beforeEach(() => {
    sd = new FakeSd();
    images = imageParts();
    server = fakeImageServer(sd, images);
    seen = [];
  });
  afterEach(() => {
    vi.useRealTimers();
    server.stop();
  });

  const draw = (over: Partial<Ask> = {}, signal = NEVER, onProgress = (p: Progress) => void seen.push(p)) =>
    drawPicture(server, ask(over), { signal, onProgress });
  /** Draws, and stops as soon as `isTime` says so. */
  const stopWhen = async (isTime: (p: Progress) => boolean) => {
    const stop = new AbortController();
    let stoppedAt = 0;
    const drawn = draw({}, stop.signal, (p) => {
      if (stoppedAt || !isTime(p)) return;
      stoppedAt = Date.now();
      stop.abort();
    });
    await expect(drawn).rejects.toMatchObject({ name: 'AbortError' });
    expect(Date.now() - stoppedAt).toBeLessThan(2000);
  };

  it('tells how far it is, and gives the picture', async () => {
    const drawn = await draw();
    expect(drawn.bytes.equals(DRAWN)).toBe(true);
    expect(drawn.size).toEqual({ width: 8, height: 6 });
    expect(drawn.ms).toBeGreaterThan(0);
    expect([...new Set(seen.map((p) => p.stage))]).toEqual(['starting', 'reading', 'drawing', 'finishing']);
    expect(seen.find((p) => p.step === 3)).toMatchObject({
      stage: 'drawing',
      steps: 8,
      preview: PREVIEW.toString('base64'),
    });
  });

  it('says how long it still takes from the second step on', async () => {
    await draw();
    const left = (step: number) => seen.find((p) => p.step === step)?.secondsLeft;
    expect(left(1)).toBeUndefined();
    expect(left(2)).toBeGreaterThan(left(3) ?? Number.NaN);
    expect(left(3)).toBeGreaterThan(left(7) ?? Number.NaN);
    // Six seconds a step in this drawing, and as long again to finish it.
    expect(left(3)).toBe(36);
  });

  it('takes the tiles of the picture to edit for reading, and those of the drawn one for finishing', async () => {
    const tiling: Frame = { stage: 'tiling', completed: 4, total: 9 };
    sd.drawings = [[tiling, ...DRAWING]];
    const stages: string[] = [];
    await draw({ source: png(40, 24) }, NEVER, ({ stage }) => void (stages.at(-1) === stage || stages.push(stage)));
    expect(stages).toEqual(['starting', 'reading', 'drawing', 'finishing']);
  });

  it('sends the words as they were typed, and in the body alone', async () => {
    await draw();
    expect(sd.bodies[0].prompt).toBe(PROMPT);
    expect(sd.rawBodies[0]).toContain('🦉 @no');
    expect(JSON.stringify(sd.starts)).not.toContain('🦉');
  });

  it('starts the server on a socket in a folder of its own, with none of the environment but where things are', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'made-up');
    await draw();
    vi.unstubAllEnvs();
    const [{ command, args, env }] = sd.starts;
    const socket = sd.child.socketPath;
    expect(command).toBe(images.server);
    expect(args).toEqual([
      ...['-l', socket],
      ...['--diffusion-model', join(images.model, 'diffusion-Q8_0.gguf')],
      ...['--vae', join(images.model, 'vae.safetensors')],
      ...['--llm', join(images.model, 'text-encoder-Q8_0.gguf')],
      ...['--llm_vision', join(images.model, 'vision-F16.gguf')],
      ...['--lora-model-dir', join(images.model, 'loras')],
      ...['--params-backend', 'te=disk,vae=disk', '--weight-residency-ttl', '10', '--mmap', '--log-level', 'info'],
    ]);
    expect(socket.endsWith('/s.sock')).toBe(true);
    expect(Buffer.byteLength(socket)).toBeLessThan(104);
    expect(statSync(dirname(socket)).mode & 0o777).toBe(0o700);
    expect(Object.keys(env).filter((name) => !['PATH', 'HOME', 'TMPDIR'].includes(name))).toEqual([]);
  });

  it('keeps the socket path short enough where the temp folder has a long name', async () => {
    vi.stubEnv('TMPDIR', join(dirname(images.model), 'x'.repeat(90)));
    await draw();
    vi.unstubAllEnvs();
    expect(Buffer.byteLength(sd.child.socketPath)).toBeLessThan(104);
  });

  it('draws at Max with the full-precision build, and starts a server only when the build changes', async () => {
    const buildOf = ({ args }: { args: string[] }) => args[args.indexOf('--diffusion-model') + 1];
    writeFileSync(join(images.model, 'diffusion-BF16.gguf'), '');
    await draw({ quality: 'best' });
    await draw({ quality: 'max', megapixels: 4 });
    await draw({ quality: 'max' });
    await draw();
    expect(sd.starts.map(buildOf)).toEqual(
      ['Q8_0', 'BF16', 'Q8_0'].map((build) => join(images.model, `diffusion-${build}.gguf`)),
    );
    expect(sd.bodies[1]).toMatchObject({ width: 2048, height: 2048, lora: [], sample_params: { sample_steps: 35 } });
  });

  it('names the file that Max lacks, and still draws the others', async () => {
    await expect(draw({ quality: 'max' })).rejects.toThrow(/can't draw at Max yet: .*diffusion-BF16\.gguf is missing/);
    expect((await draw()).bytes.equals(DRAWN)).toBe(true);
  });

  it('gives an edit the proportions of its picture', async () => {
    const source = greyJpeg(4032, 3024);
    await draw({ source });
    expect(sd.bodies[0]).toMatchObject({ width: 1184, height: 896, ref_images: [source.toString('base64')] });
  });

  it('stops while the server starts', async () => {
    sd.startDelayMs = 60_000;
    const stop = new AbortController();
    const drawn = draw({}, stop.signal);
    drawn.catch(() => {});
    await vi.waitFor(() => expect(sd.starts).toHaveLength(1));
    stop.abort();
    await expect(drawn).rejects.toMatchObject({ name: 'AbortError' });
    expect(sd.rawBodies).toEqual([]);
    expect(sd.child.isGone).toBe(true);
  });

  it('stops before it began, and starts nothing', async () => {
    await expect(draw({}, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
    expect(sd.starts).toEqual([]);
  });

  it('stops in the middle, and keeps a server that does as it is asked', async () => {
    sd.drawings = [ENDLESS];
    await stopWhen((p) => p.step === 3);
    expect(sd.requests).toContain('POST /sdcpp/v1/jobs/job_1/cancel');
    expect(sd.child.isGone).toBe(false);
  });

  it('kills a server that goes on drawing', async () => {
    sd.drawings = [ENDLESS];
    sd.ignoresCancel = true;
    await stopWhen((p) => p.step === 3);
    expect(sd.child.isGone).toBe(true);
    expect(existsSync(dirname(sd.child.socketPath))).toBe(false);
  });

  it('kills a server that was stopped before it said which job it took', async () => {
    sd.isMute = true;
    const stop = new AbortController();
    const drawn = draw({}, stop.signal);
    await vi.waitFor(() => expect(sd.rawBodies).toHaveLength(1));
    stop.abort();
    await expect(drawn).rejects.toMatchObject({ name: 'AbortError' });
    expect(sd.child.isGone).toBe(true);
  });

  it('says why the server died in the middle, and starts another for the next', async () => {
    sd.onLook = (looks) => looks === 4 && sd.child.die('\u001b[K[E] ggml_metal: out of memory --- ggml.cpp:12');
    const failed = draw();
    await expect(failed).rejects.toThrow('ggml_metal: out of memory');
    await expect(failed).rejects.toThrow('Close other models or programs that use a lot of memory');
    sd.onLook = undefined;
    // The job was the dead server's: no other one was started to ask for it.
    expect(sd.starts).toHaveLength(1);
    expect((await draw()).bytes.equals(DRAWN)).toBe(true);
    expect(sd.starts).toHaveLength(2);
    expect(existsSync(dirname(sd.children[0].socketPath))).toBe(false);
  });

  it('says why the server did not start', async () => {
    sd.failsToStart = '[E] unknown argument: --mmap';
    await expect(draw()).rejects.toThrow('unknown argument: --mmap');
  });

  it('ends a server that is too slow to start, and starts another for the next', async () => {
    sd.startDelayMs = 60_000;
    const failed = draw();
    failed.catch(() => {});
    await vi.waitFor(() => expect(sd.starts).toHaveLength(1));
    const now = performance.now();
    const clock = vi.spyOn(performance, 'now').mockReturnValue(now + 119_000);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(sd.child.isGone).toBe(false);
    clock.mockReturnValue(now + 121_000);
    await expect(failed).rejects.toThrow('did not start within two minutes');
    clock.mockRestore();
    expect(sd.child.isGone).toBe(true);
    expect(existsSync(dirname(sd.child.socketPath))).toBe(false);
    sd.startDelayMs = 0;
    expect((await draw()).bytes.equals(DRAWN)).toBe(true);
    expect(sd.starts).toHaveLength(2);
  });

  it('gives no reason when the server was killed without a word', async () => {
    const bar = '\r  |============>                                     | 2/8 -   6.19s/it - ETA 00:52\u001b[K';
    sd.onLook = (looks) => {
      if (looks !== 4) return;
      sd.child.stdout.write(`[I] sampling started: method=er_sde, steps=8 --- sampling.cpp:59\n${bar}`);
      setImmediate(() => sd.child.kill());
    };
    const sentence =
      'The picture server stopped. Close other models or programs that use a lot of memory, then try again.';
    await expect(draw()).rejects.toThrow(new Error(sentence));
  });

  it('does not lose a drawing to a few looks that failed', async () => {
    const answers = [
      undefined,
      { status: 500, text: '{}' },
      { status: 200, text: '{"id":' },
      { status: 200, text: 'null' },
    ];
    sd.badLook = (looks) => answers[looks % 5];
    expect((await draw()).bytes.equals(DRAWN)).toBe(true);
    expect(sd.starts).toHaveLength(1);
  });

  it('does not lose a drawing to a connection that broke, while the server still listens', async () => {
    sd.badLook = (looks) => (looks === 5 ? 'hangs up' : undefined);
    expect((await draw()).bytes.equals(DRAWN)).toBe(true);
    expect(sd.starts).toHaveLength(1);
  });

  it('has the server end a job that it gives up on', async () => {
    sd.drawings = [ENDLESS];
    sd.badLook = (looks) => (looks > 2 && looks < 7 ? { status: 500, text: '{}' } : undefined);
    await expect(draw()).rejects.toThrow('(500)');
    expect(sd.requests).toContain('POST /sdcpp/v1/jobs/job_1/cancel');
    expect(sd.child.isGone).toBe(false);
  });

  it('kills a server that may have taken a job without saying which', async () => {
    sd.refusal = { status: 202, message: 'an answer without an id' };
    await expect(draw()).rejects.toThrow('did not take the drawing');
    expect(sd.child.isGone).toBe(true);
  });

  it('gives the next drawing to a new server when the end of the last one is slow to show', async () => {
    sd.closeDelayMs = 5000;
    sd.onLook = (looks) => looks === 4 && sd.children.length === 1 && sd.child.die('[E] out of memory');
    await expect(draw()).rejects.toThrow('The picture server did not answer');
    expect((await draw()).bytes.equals(DRAWN)).toBe(true);
    expect(sd.starts).toHaveLength(2);
  });

  it("repeats neither an earlier drawing's words nor a short line of its own", async () => {
    await draw({ prompt: 'my secret first drawing' });
    sd.child.stderr.write('[E] prompt: my secret first drawing\n');
    await new Promise((resolve) => setTimeout(resolve, 20));
    sd.onLook = (looks) => looks === 2 && sd.child.kill();
    const errors = [await draw({ prompt: 'zebra' }).catch((e: Error) => e.message)];
    for (const quoted of ['nude', '"nude"', '[E] nude.']) {
      sd.onLook = (looks) => looks === 2 && sd.child.die(quoted);
      errors.push(await draw({ prompt: 'my wife in a red hat,\nnude' }).catch((e: Error) => e.message));
    }
    expect(errors).toHaveLength(4);
    for (const error of errors) expect(error).toMatch(/^The picture server stopped\. Close/);
  });

  it('never repeats the words in an error, whoever quotes them', async () => {
    const words = 'a teapot on a wooden table\nby the window';
    const quoted = JSON.stringify(words);
    sd.onLook = () => sd.child.die(`[E] could not draw ${quoted}`);
    const errors = [await draw({ prompt: words }).catch((e: Error) => e.message)];
    sd.onLook = undefined;
    sd.refusal = { status: 400, message: `bad prompt: ${quoted.slice(0, 20)}` };
    errors.push(await draw({ prompt: words }).catch((e: Error) => e.message));
    sd.drawings = [[{ status: 'failed', stage: 'sampling', error: `no picture for ${words.toUpperCase()}` }]];
    errors.push(await draw({ prompt: words }).catch((e: Error) => e.message));
    expect(errors).toHaveLength(3);
    for (const error of errors) {
      expect(error).toMatch(/^[A-Z].*\.$/);
      expect(error).not.toMatch(/teapot|wooden|window/i);
    }
  });

  it("gives the server's reason when it took the job and could not draw it", async () => {
    sd.drawings = [[{ status: 'failed', stage: 'sampling', error: 'generate_image returned empty results' }]];
    await expect(draw()).rejects.toThrow('generate_image returned empty results');
  });

  it('names the first file that is missing and where to read what to do, and starts nothing', async () => {
    rmSync(images.model, { recursive: true });
    const failed = draw();
    await expect(failed).rejects.toThrow(join(images.model, 'diffusion-Q8_0.gguf'));
    await expect(failed).rejects.toThrow('docs/guide/pictures.md');
    expect(sd.starts).toEqual([]);
  });

  const drawnAs = (image: Buffer | undefined): Frame[] => [{ status: 'completed', stage: 'encoding', image }];

  it('takes nothing that is no PNG, or that is too large', async () => {
    sd.drawings = [
      drawnAs(Buffer.from('<html>')),
      drawnAs(greyJpeg(40, 24)),
      drawnAs(undefined),
      drawnAs(Buffer.concat([DRAWN, Buffer.alloc(MAX_TOOL_IMAGE_BYTES)])),
    ];
    for (let i = 0; i < 3; i++) await expect(draw()).rejects.toThrow('gave no picture');
    await expect(draw()).rejects.toThrow('20 MB');
  });
});

describe('ImageServer', () => {
  let sd: FakeSd;
  beforeEach(() => {
    sd = new FakeSd();
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const look = (server: ImageServer) => server.request('GET', '/sdcpp/v1/capabilities');

  it('starts one child for two requests at once, and ends it with its folder', async () => {
    sd.startDelayMs = 20;
    const server = fakeImageServer(sd);
    expect(await Promise.all([look(server), look(server)])).toEqual([
      { supported_modes: ['img_gen'] },
      { supported_modes: ['img_gen'] },
    ]);
    expect(sd.starts).toHaveLength(1);
    server.stop();
    expect(sd.child.isGone).toBe(true);
    expect(existsSync(dirname(sd.child.socketPath))).toBe(false);
  });

  it('ends its child ten minutes after the last request', async () => {
    const server = fakeImageServer(sd);
    await look(server);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await look(server);
    vi.advanceTimersByTime(9 * 60_000);
    await look(server);
    vi.advanceTimersByTime(9 * 60_000);
    expect(sd.child.isGone).toBe(false);
    vi.advanceTimersByTime(60_000);
    expect(sd.child.isGone).toBe(true);
    expect(existsSync(dirname(sd.child.socketPath))).toBe(false);
  });

  it('starts another when the settings name another model', async () => {
    let images = imageParts();
    const server = new ImageServer({ images: () => images, spawn: sd.spawn });
    await look(server);
    images = imageParts();
    await look(server);
    expect(sd.starts.map(({ command }) => command)[1]).toBe(images.server);
    expect(sd.children.map((child) => child.isGone)).toEqual([true, false]);
    server.stop();
  });

  it('says so when the start itself throws, and leaves no folder', async () => {
    const folder = tempDir('sd');
    vi.stubEnv('TMPDIR', folder);
    const spawn = () => {
      throw Object.assign(new Error('spawn ENOEXEC'), { code: 'ENOEXEC' });
    };
    const images = imageParts();
    const server = new ImageServer({ images: () => images, spawn });
    const before = readdirSync(folder);
    await expect(look(server)).rejects.toThrow(
      'The picture server could not be started: ENOEXEC. docs/guide/pictures.md',
    );
    expect(readdirSync(folder)).toEqual(before);
    vi.unstubAllEnvs();
  });

  it('says so when the program cannot be started', async () => {
    const images = imageParts(); // its sd-server is an empty file that may not be run
    const server = new ImageServer({ images: () => images });
    await expect(look(server)).rejects.toThrow(/^The picture server could not be started.*EACCES/);
  });
});
