import { getEventListeners } from 'node:events';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeSpeech, type SpeechPlan, synthesize } from '../src/voice/tts';

/**
 * The Caramel-2 engine talks to a persistent Python helper over a framed protocol (src/voice/quail_tts.py). These
 * tests stand in for the helper with a fake `python` that speaks the same frames, so the framing and the abort path
 * are tested without a 2.4 GB model.
 */

/** A fake `python` that emulates the helper: R on start, then W+D per request, echoing the text back as PCM. */
function fakePython(body: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'quail-tts-python-'));
  const path = join(dir, 'python');
  writeFileSync(path, `#!/usr/bin/env python3\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

/** A plan whose `python` is the fake, and whose model folder is ignored (the fake never reads it). */
function plan(python: string): SpeechPlan {
  return { model: '/m', python, voice: 'caramel-2-female', tone: 'normal', bestOf: 1 };
}

afterEach(() => {
  closeSpeech();
  vi.unstubAllEnvs();
});

describe('Caramel-2 subprocess protocol', () => {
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
    expect(a.sampleRate).toBe(48000);
    expect(a.pcm.length).toBe(2);
    expect(b.pcm.length).toBe(2);
  });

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
    await expect(synthesize(p, 'quit', { signal })).rejects.toThrow('the Caramel-2 helper stopped');
    expect(getEventListeners(signal, 'abort')).toEqual([]);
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
 * A folder standing in for the Caramel-2 repo: a caramel.py whose engine uses `output` as the real one does (a Path,
 * never a string), and just enough numpy and soundfile for the helper, so the real quail_tts.py runs without MLX.
 */
function fakeCaramelRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'quail-tts-caramel-'));
  writeFileSync(
    join(dir, 'caramel.py'),
    `
class CaramelEngine:
    def generate(self, text, voice, style, best_of, output=None):
        if output.suffix.lower() != ".wav" or not output.is_absolute():
            raise ValueError("expected an absolute .wav path")
        output.write_bytes(b"audio")
`,
  );
  writeFileSync(
    join(dir, 'numpy.py'),
    `
import struct
class Samples(list):
    def __mul__(self, other):
        return Samples(a * b for a, b in zip(self, other if isinstance(other, list) else [other] * len(self)))
    def astype(self, kind):
        return self
    def tobytes(self):
        return struct.pack("<%dh" % len(self), *(int(x) for x in self))
def clip(xs, lo, hi): return Samples(max(lo, min(hi, x)) for x in xs)
def sign(xs): return Samples((x > 0) - (x < 0) for x in xs)
def abs(xs): return Samples(x if x >= 0 else -x for x in xs)
def round(xs): return Samples(int(x + 0.5) for x in xs)
`,
  );
  writeFileSync(
    join(dir, 'soundfile.py'),
    `
def read(path, dtype, always_2d):
    with open(path, "rb") as f:
        assert f.read() == b"audio"
    return [0.0, 1.0, -1.0], 48000
`,
  );
  return dir;
}

describe('the Caramel-2 helper (quail_tts.py)', () => {
  it('gives the engine a Path to write to and streams back what it wrote', async () => {
    const model = fakeCaramelRepo();
    vi.stubEnv('PYTHONPATH', model);
    vi.stubEnv('PYTHONDONTWRITEBYTECODE', '1');
    const { pcm } = await synthesize({ ...plan('python3'), model }, 'Hello.');
    expect([...pcm]).toEqual([0, 32767, -32767]);
  });
});
