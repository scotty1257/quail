#!/usr/bin/env python3
"""quail's Caramel-2 TTS helper: keeps the model loaded and streams audio back.

quail runs this as a persistent subprocess so the ~2.4 GB model loads once, not
once per sentence. It reads one JSON request per line on stdin and writes
length-prefixed frames on stdout:

    [4-byte little-endian length][1-byte kind][payload]

kinds: R = ready (model loaded), W = a chunk of 16-bit mono PCM, D = request
done, E = error (payload is the message), C = cancelled (SIGINT interrupted the
request; the model stays loaded). A request is {"text", "voice", "tone",
"best_of"}. The model folder is the caramel repo root (the folder holding
caramel.py and weights/), passed as argv[1]. SIGINT aborts the request in
flight; the loop keeps reading, so quail can interrupt a long sentence and
still use the loaded model for the next one.
"""

import json
import signal
import struct
import sys
import tempfile
from pathlib import Path

import numpy as np
import soundfile as sf

in_flight = False


def pcm16(samples):
    """Float samples in [-1, 1] as 16-bit mono PCM, clipped and symmetric."""
    x = np.clip(samples, -1, 1)
    return (np.sign(x) * np.round(np.abs(x) * 32767)).astype("<i2").tobytes()


def send(kind, payload=b""):
    sys.stdout.buffer.write(struct.pack("<I", len(payload) + 1) + kind + payload)
    sys.stdout.buffer.flush()


def on_sigint(signum, frame):
    if in_flight:
        send(b"C")
        raise KeyboardInterrupt


def main():
    global in_flight
    caramel_dir = Path(sys.argv[1])
    sys.path.insert(0, str(caramel_dir))
    from caramel import CaramelEngine

    signal.signal(signal.SIGINT, on_sigint)
    engine = CaramelEngine()
    send(b"R")
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req = json.loads(line)
        text = req["text"]
        voice = req.get("voice", "caramel-2-female")
        tone = req.get("tone", "normal")
        best_of = req.get("best_of", 1)
        in_flight = True
        try:
            with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as f:
                out = Path(f.name)  # generate() reads output.suffix, so a string fails
            try:
                engine.generate(
                    text,
                    voice=voice,
                    style=tone,
                    best_of=best_of,
                    output=out,
                )
                data, _ = sf.read(out, dtype="float32", always_2d=False)
                send(b"W", pcm16(data))
            finally:
                out.unlink()
            send(b"D")
        except KeyboardInterrupt:
            pass  # the C frame was already sent by the handler
        except Exception as e:  # noqa: BLE001 - report any failure to quail
            send(b"E", str(e).encode("utf-8", "replace"))
        finally:
            in_flight = False


if __name__ == "__main__":
    main()
