import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { getEventListeners } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { findExecutable } from '../src/voice/dictate';
import { closeSpeech, type SpeechPlan, synthesize, warmSpeech } from '../src/voice/tts';

/**
 * The voice engine talks to a persistent Python helper over a framed protocol (src/voice/quail_tts.py). These
 * tests stand in for the helper with a fake `python` that speaks the same frames, so the framing and the abort path
 *  are tested without the 3.1 GB model. The tests further down run the real helper, with stand-ins for MLX.
 */

/** A fake `python` that emulates the helper: R on start, then W+D per request, echoing the text back as PCM. */
function fakePython(body: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'quail-tts-python-'));
  const path = join(dir, 'python');
  writeFileSync(path, `#!/usr/bin/env python3\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

/** A plan whose `python` is the fake; the fake reads neither the model folder nor the clip. */
function plan(python: string): SpeechPlan {
  return { model: '/m', python, sox: '/bin/sox', refAudio: '/v/clip.wav', refText: 'Said so.', speed: 1.06 };
}

afterEach(() => {
  closeSpeech();
});

describe('voice helper protocol', () => {
  it('loads the model once and makes speech for several requests', async () => {
    const python = fakePython(`
import struct, sys
def send(kind, payload=b""):
    sys.stdout.buffer.write(struct.pack("<I", len(payload) + 1) + kind + payload)
    sys.stdout.buffer.flush()
send(b"R")
for line in sys.stdin:
    send(b"W", struct.pack("<hh", 0, 1))
    send(b"D")
`);
    const p = plan(python);
    const a = await synthesize(p, 'Hello.');
    const b = await synthesize(p, 'World.');
    expect(a.sampleRate).toBe(24000);
    expect(a.pcm.length).toBe(2);
    expect(b.pcm.length).toBe(2);
  });

  it('hands each W frame to onPcm before resolving', async () => {
    const python = fakePython(`
import struct, sys
def send(kind, payload=b""):
    sys.stdout.buffer.write(struct.pack("<I", len(payload) + 1) + kind + payload)
    sys.stdout.buffer.flush()
send(b"R")
for line in sys.stdin:
    send(b"W", struct.pack("<hh", 1, 2))
    send(b"W", struct.pack("<h", 3))
    send(b"D")
`);
    const heard: (number[] | string)[] = [];
    const speech = await synthesize(plan(python), 'Hello.', { onPcm: (pcm) => heard.push([...pcm]) });
    heard.push('resolved');
    expect(heard).toEqual([[1, 2], [3], 'resolved']);
    expect([...speech.pcm]).toEqual([1, 2, 3]);
  });

  it('hands nothing more to onPcm once the request is stopped', async () => {
    const python = fakePython(`
import signal, struct, sys
def send(kind, payload=b""):
    sys.stdout.buffer.write(struct.pack("<I", len(payload) + 1) + kind + payload)
    sys.stdout.buffer.flush()
signal.signal(signal.SIGINT, signal.SIG_IGN)
send(b"R")
for line in sys.stdin:
    frame = struct.pack("<I", 3) + b"W" + struct.pack("<h", 1)
    end = struct.pack("<I", 1) + b"C"
    # One write, so both W frames are read together.
    sys.stdout.buffer.write(frame + frame + end)
    sys.stdout.buffer.flush()
`);
    const c = new AbortController();
    let count = 0;
    const speech = synthesize(plan(python), 'Hello.', {
      signal: c.signal,
      onPcm: () => {
        count++;
        c.abort();
      },
    });
    await expect(speech).rejects.toThrow('aborted');
    expect(count).toBe(1);
  });

  it('sends the clip, its transcript and the speed with each request, and sox in the environment', async () => {
    const python = fakePython(`
import json, os, struct, sys
def send(kind, payload=b""):
    sys.stdout.buffer.write(struct.pack("<I", len(payload) + 1) + kind + payload)
    sys.stdout.buffer.flush()
send(b"R")
for line in sys.stdin:
    send(b"E", json.dumps([json.loads(line), os.environ.get("QUAIL_SOX"), sys.argv[2]]).encode())
`);
    const failed = await synthesize(plan(python), 'Hello.').catch((e: Error) => JSON.parse(e.message));
    expect(failed).toEqual([
      { text: 'Hello.', ref_audio: '/v/clip.wav', ref_text: 'Said so.', speed: 1.06 },
      '/bin/sox',
      '/m',
    ]);
  });

  it('rejects with what onPcm throws, interrupts the helper once, and keeps the queue going', async () => {
    const python = fakePython(`
import signal, struct, sys, time
def send(kind, payload=b""):
    sys.stdout.buffer.write(struct.pack("<I", len(payload) + 1) + kind + payload)
    sys.stdout.buffer.flush()
def on_int(signum, frame):
    raise KeyboardInterrupt
signal.signal(signal.SIGINT, on_int)
send(b"R")
n = 0
for line in sys.stdin:
    n += 1
    try:
        send(b"W", struct.pack("<h", n))
        if n == 1:
            send(b"W", struct.pack("<h", n))
            while True:
                time.sleep(1)
        send(b"D")
    except KeyboardInterrupt:
        send(b"C")
`);
    let calls = 0;
    const failed = synthesize(plan(python), 'Hello.', {
      onPcm: () => {
        calls++;
        throw new Error('the player is gone');
      },
    });
    const next = synthesize(plan(python), 'Again.');
    await expect(failed).rejects.toThrow('the player is gone');
    expect(calls).toBe(1);
    // The same helper, so the model stayed loaded: it counts this as its second request.
    expect([...(await next).pcm]).toEqual([2]);
  }, 10_000);

  it('rejects with the helper message when the helper reports an error', async () => {
    const python = fakePython(`
import struct, sys
def send(kind, payload=b""):
    sys.stdout.buffer.write(struct.pack("<I", len(payload) + 1) + kind + payload)
    sys.stdout.buffer.flush()
send(b"R")
for line in sys.stdin:
    send(b"E", b"boom")
`);
    await expect(synthesize(plan(python), 'Hello.')).rejects.toThrow('boom');
  });

  it('stops listening for an abort once a request is answered, so one Stop interrupts the helper once', async () => {
    const python = fakePython(`
import struct, sys
def send(kind, payload=b""):
    sys.stdout.buffer.write(struct.pack("<I", len(payload) + 1) + kind + payload)
    sys.stdout.buffer.flush()
send(b"R")
for line in sys.stdin:
    if "fail" in line:
        send(b"E", b"boom")
    elif "quit" in line:
        sys.exit(1)
    else:
        send(b"D")
`);
    // The pieces of one answer share a signal.
    const { signal } = new AbortController();
    const p = plan(python);
    await synthesize(p, 'Hello.', { signal });
    await expect(synthesize(p, 'fail', { signal })).rejects.toThrow('boom');
    await expect(synthesize(p, 'quit', { signal })).rejects.toThrow('the voice helper stopped');
    expect(getEventListeners(signal, 'abort')).toEqual([]);
  });

  /** A helper that answers each request with its own process id, as the error. */
  const PID_HELPER = `
import os, struct, sys, time
def send(kind, payload=b""):
    sys.stdout.buffer.write(struct.pack("<I", len(payload) + 1) + kind + payload)
    sys.stdout.buffer.flush()
send(b"R")
for line in sys.stdin:
    if "slow" in line:
        time.sleep(0.5)
    send(b"E", str(os.getpid()).encode())
`;
  const pidOf = (p: SpeechPlan, text = 'Hello.'): Promise<number> =>
    synthesize(p, text).then(
      () => Number.NaN,
      (e: Error) => Number(e.message),
    );
  const isRunning = (pid: number) => {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  };

  it('closes the helper of another voice or speed before loading a second model', async () => {
    const a = plan(fakePython(PID_HELPER));
    const first = await pidOf(a);
    const second = await pidOf({ ...a, speed: 1.2 });
    expect(second).not.toBe(first);
    await vi.waitFor(() => expect(isRunning(first)).toBe(false));
    expect(isRunning(second)).toBe(true);
  });

  it('does not cut a sentence being made when another speed is warmed', async () => {
    const a = plan(fakePython(PID_HELPER));
    const first = await pidOf(a);
    const slow = pidOf(a, 'slow');
    await new Promise((r) => setTimeout(r, 100));
    warmSpeech({ ...a, speed: 1.2 });
    expect(await slow).toBe(first);
  });

  it('aborts a request with an AbortError and keeps the model loaded', async () => {
    const python = fakePython(`
import signal, struct, sys, time
def send(kind, payload=b""):
    sys.stdout.buffer.write(struct.pack("<I", len(payload) + 1) + kind + payload)
    sys.stdout.buffer.flush()
send(b"R")
def on_int(signum, frame):
    send(b"C")
    raise KeyboardInterrupt
signal.signal(signal.SIGINT, on_int)
n = 0
for line in sys.stdin:
    n += 1
    try:
        if n == 1:
            # The first request runs until SIGINT interrupts it (like engine.generate).
            while True:
                time.sleep(1)
    except KeyboardInterrupt:
        continue  # the C frame was sent; the model stays loaded for the next request
    send(b"W", struct.pack("<hh", 0, 1))
    send(b"D")
`);
    const c = new AbortController();
    const p = synthesize(plan(python), 'Hello.', { signal: c.signal });
    // Let the request reach the helper and the abort listener attach before interrupting.
    await new Promise((r) => setTimeout(r, 300));
    c.abort();
    await expect(p).rejects.toThrow('aborted');
    // The model stays loaded: a second request still works.
    const again = await synthesize(plan(python), 'Again.');
    expect(again.pcm.length).toBe(2);
  });
});

/**
 * Stand-ins for the helper's two imports, so the real quail_tts.py runs without MLX. The fake model's behaviour is
 * picked by the request's text, "<mode> <hz>": `tone` yields three 0.2 s pieces, `slow` twenty with a pause before
 * each, `long` a hundred in quick succession (more audio than the pipes hold), `tiny` 0.05 s of silence. It records what it was given. The numpy stand-in does only what the helper asks.
 */
const FAKE_MODEL = `
import json, math, os, time

class Result:
    def __init__(self, audio):
        self.audio = audio

class Model:
    def generate(self, text, ref_audio, ref_text, lang_code, stream, streaming_interval, verbose):
        with open(os.environ["FAKE_RECORD"], "w") as f:
            json.dump(dict(text=text, ref_audio=ref_audio, ref_text=ref_text, lang_code=lang_code,
                           stream=stream, offline=os.environ.get("HF_HUB_OFFLINE")), f)
        mode, _, hz = text.partition(" ")
        if mode == "tiny":
            yield Result([0.0] * 1200)
            return
        for i in range({"slow": 20, "long": 100}.get(mode, 3)):
            if mode in ("slow", "long"):
                time.sleep(0.3 if mode == "slow" else 0.02)
            yield Result([0.5 * math.sin(2 * math.pi * int(hz) * (i * 4800 + n) / 24000) for n in range(4800)])
        open(os.environ["FAKE_RECORD"] + ".done", "w").close()

def load_model(path):
    if os.environ.get("FAKE_LOAD_ERROR"):
        raise FileNotFoundError(os.environ["FAKE_LOAD_ERROR"])
    print("a library printing to stdout must not break the frames")
    return Model()
`;

const FAKE_NUMPY = `
import struct

float32 = "float32"

class Samples(list):
    def __mul__(self, other):
        others = other if isinstance(other, list) else [other] * len(self)
        return Samples(a * b for a, b in zip(self, others))
    def reshape(self, shape):
        return self
    def astype(self, kind):
        return self
    def tobytes(self):
        return struct.pack("<%dh" % len(self), *(int(x) for x in self))

def asarray(xs, dtype=None): return Samples(xs)
def clip(xs, lo, hi): return Samples(max(lo, min(hi, x)) for x in xs)
def sign(xs): return Samples((x > 0) - (x < 0) for x in xs)
def abs(xs): return Samples(x if x >= 0 else -x for x in xs)
def round(xs): return Samples(int(x + 0.5) for x in xs)
`;

interface Frame {
  kind: string;
  payload: Buffer;
}

const sox = findExecutable('sox');

describe.skipIf(!sox)('Qwen3-TTS helper', () => {
  let helper: ChildProcessWithoutNullStreams | undefined;

  afterEach(() => {
    helper?.kill('SIGKILL');
    helper = undefined;
  });

  /** Run the real helper against the fakes. `next` gives its frames one at a time. */
  function startHelper(env: Record<string, string> = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'quail-tts-mlx-'));
    mkdirSync(join(dir, 'mlx_audio', 'tts'), { recursive: true });
    writeFileSync(join(dir, 'mlx_audio', '__init__.py'), '');
    writeFileSync(join(dir, 'mlx_audio', 'tts', '__init__.py'), '');
    writeFileSync(join(dir, 'mlx_audio', 'tts', 'utils.py'), FAKE_MODEL);
    writeFileSync(join(dir, 'numpy.py'), FAKE_NUMPY);
    const record = join(dir, 'record.json');
    const child = spawn('python3', [resolve('src/voice/quail_tts.py'), dir], {
      env: {
        ...process.env,
        PYTHONPATH: dir,
        PYTHONDONTWRITEBYTECODE: '1',
        QUAIL_SOX: sox,
        FAKE_RECORD: record,
        FAKE_LOAD_ERROR: '',
        HF_HUB_OFFLINE: '', // the helper must set it itself, whatever the shell exports
        ...env,
      },
    });
    helper = child;
    let stderr = '';
    child.stderr.on('data', (d: Buffer) => (stderr += d));
    let isClosed = false;

    const frames: Frame[] = [];
    let buffer = Buffer.alloc(0);
    let wake = () => {};
    child.stdout.on('data', (d: Buffer) => {
      buffer = Buffer.concat([buffer, d]);
      while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32LE(0)) {
        const end = 4 + buffer.readUInt32LE(0);
        frames.push({ kind: String.fromCharCode(buffer[4]), payload: buffer.subarray(5, end) });
        buffer = buffer.subarray(end);
      }
      wake();
    });
    child.on('close', () => {
      isClosed = true;
      wake();
    });
    const next = async (): Promise<Frame> => {
      while (!frames.length) {
        if (isClosed) throw new Error(`the helper exited: ${stderr}`);
        await new Promise<void>((r) => (wake = r));
      }
      return frames.shift() as Frame;
    };
    /** Frames up to and including the first of kind `last`. */
    const until = async (last: string): Promise<Frame[]> => {
      const got = [await next()];
      while (got[got.length - 1].kind !== last) got.push(await next());
      return got;
    };
    const ask = (text: string) =>
      child.stdin.write(`${JSON.stringify({ text, ref_audio: '/v/clip.wav', ref_text: 'Said so.', speed: 1.06 })}\n`);
    return { child, next, until, ask, record };
  }

  const kinds = (frames: Frame[]) => frames.map((f) => f.kind).join('');
  const audio = (frames: Frame[]) => Buffer.concat(frames.filter((f) => f.kind === 'W').map((f) => f.payload));

  /** The pitch of 16-bit PCM at 24 kHz, from how often it crosses zero. */
  function hertz(pcm: Buffer): number {
    let crossings = 0;
    for (let i = 2; i < pcm.length; i += 2) {
      if (pcm.readInt16LE(i - 2) < 0 !== pcm.readInt16LE(i) < 0) crossings++;
    }
    return (crossings / 2) * (24000 / (pcm.length / 2));
  }

  it('sends the first W while the model is still speaking', async () => {
    const h = startHelper();
    h.ask('slow 440');
    await h.until('W');
    // The fake model leaves this once it has yielded its last piece, 6 s after its first.
    expect(existsSync(`${h.record}.done`)).toBe(false);
  });

  it('answers with W frames of whole samples and then D, at 24 kHz', async () => {
    const h = startHelper();
    h.ask('tone 440');
    const got = await h.until('D');
    expect(kinds(got)).toMatch(/^RW+D$/);
    for (const f of got.filter((f) => f.kind === 'W')) expect(f.payload.length % 2).toBe(0);
    const expected = (0.6 * 24000) / 1.06;
    expect(Math.abs(audio(got).length / 2 - expected)).toBeLessThan(expected * 0.1);
  });

  it('passes the reference clip and transcript to generate', async () => {
    const h = startHelper();
    h.ask('tone 440');
    await h.until('D');
    expect(JSON.parse(readFileSync(h.record, 'utf8'))).toEqual({
      text: 'tone 440',
      ref_audio: '/v/clip.wav',
      ref_text: 'Said so.',
      lang_code: 'english',
      stream: true,
      offline: '1',
    });
  });

  it('cancel leaves no stray frames', async () => {
    const h = startHelper();
    h.ask('slow 440');
    await h.until('W');
    h.child.kill('SIGINT');
    await h.until('C');
    h.ask('tone 1760');
    const second = await h.until('D');
    expect(kinds(second)).toMatch(/^W+D$/);
    // Every sample after the C is the second request's tone.
    expect(audio(second).length / 2).toBeGreaterThan((0.5 * 24000) / 1.06);
    expect(hertz(audio(second))).toBeGreaterThan(1500);
  });

  it('exits when quail goes away mid-sentence', async () => {
    const h = startHelper();
    const exited = new Promise((r) => h.child.once('exit', r));
    h.ask('long 440');
    await h.until('W');
    h.child.stdout.destroy();
    await exited;
  }, 5000);

  it('a one-word request still ends with D', async () => {
    const h = startHelper();
    h.ask('tiny 0');
    expect(kinds(await h.until('D'))).toMatch(/^RW*D$/);
  });

  it('a missing model file is an error, not a download', async () => {
    const h = startHelper({ FAKE_LOAD_ERROR: 'config.json' });
    // R comes first even so: quail sends nothing before it.
    expect((await h.next()).kind).toBe('R');
    for (let i = 0; i < 2; i++) {
      h.ask('tone 440');
      const reply = await h.next();
      expect(reply.kind).toBe('E');
      expect(reply.payload.toString()).toContain('config.json');
    }
    expect(h.child.exitCode).toBeNull();
  }, 5000);

  it('a sox that fails is named, with what it said, and the helper keeps running', async () => {
    const broken = join(mkdtempSync(join(tmpdir(), 'quail-tts-sox-')), 'sox');
    writeFileSync(broken, '#!/bin/sh\necho "bad effect" >&2\nexit 2\n');
    chmodSync(broken, 0o755);
    const h = startHelper({ QUAIL_SOX: broken });
    await h.until('R');
    for (let i = 0; i < 2; i++) {
      h.ask('long 440');
      const reply = await h.next();
      expect(reply.kind).toBe('E');
      expect(reply.payload.toString()).toContain('sox failed (exit 2)');
      expect(reply.payload.toString()).toContain('bad effect');
    }
    expect(h.child.exitCode).toBeNull();
  }, 10_000);
});
