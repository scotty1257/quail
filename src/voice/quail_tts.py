#!/usr/bin/env python3
"""quail's Qwen3-TTS helper: keeps the model loaded and streams speech back.

quail runs this as a persistent subprocess so the model loads once, not once per
sentence. It reads one JSON request per line on stdin and writes length-prefixed
frames on stdout:

    [4-byte little-endian length][1-byte kind][payload]

kinds: R = ready, W = a piece of 24 kHz 16-bit mono PCM (many per request), D =
request done, E = error (payload is the message), C = cancelled (SIGINT
interrupted the request; the model stays loaded). A request is {"text",
"ref_audio", "ref_text", "speed"}: the model copies the voice of the reference
clip, whose transcript is ref_text. The model folder is argv[1]. A model that
fails to load still gets R, and then E for every request, because quail sends
nothing before R.

The model's audio goes through sox for the delivery (pace, pause cap, polish).
One sox runs for the whole of each request: changing the tempo without changing
the pitch, and cutting long pauses, both need the audio as one continuous
stream, and would click or miss pauses at the seams if each piece got its own.
"""

import contextlib
import json
import os
import signal
import struct
import subprocess
import sys
import tempfile
import threading
from pathlib import Path

import numpy as np

RATE = "24000"
RAW = ["-t", "raw", "-r", RATE, "-e", "signed-integer", "-b", "16", "-c", "1"]

# Frames are written by the request's sox reader as well as by the main thread.
writing = threading.Lock()

# The cancel flag of the request in flight; None when a SIGINT has nothing to stop.
in_flight = None


def pcm16(samples):
    """Float samples in [-1, 1] as 16-bit mono PCM, clipped and symmetric."""
    x = np.clip(samples, -1, 1)
    return (np.sign(x) * np.round(np.abs(x) * 32767)).astype("<i2").tobytes()


def send(kind, payload=b"", unless=None):
    """Write one frame, unless the `unless` event is set by the time the frame's turn comes.

    A stdout that cannot be written means quail is gone: the helper exits at once, from whichever thread found out.
    """
    with writing:
        if unless is not None and unless.is_set():
            return
        # __stdout__, not stdout: main() points stdout elsewhere to keep prints out of the frames.
        try:
            sys.__stdout__.buffer.write(struct.pack("<I", len(payload) + 1) + kind + payload)
            sys.__stdout__.buffer.flush()
        except OSError:
            os._exit(1)  # sys.exit would only end this thread, and flushing on the way out would fail again


def on_sigint(signum, frame):
    """Cancel the request in flight. A second SIGINT must not interrupt the cleanup, so it finds nothing."""
    global in_flight
    if in_flight:
        cancelled, in_flight = in_flight, None
        cancelled.set()
        raise KeyboardInterrupt


def effects(speed):
    """The sox chain that gives the voice its delivery. It ends in a fixed gain: `norm` would need the whole file."""
    return [
        *("gain", "-4"),
        *("silence", "-l", "1", "0.05", "0.5%", "-1", "0.35", "0.5%"),
        *("tempo", "-s", str(speed)),
        *("highpass", "70", "bass", "+2", "180"),
        *("equalizer", "3200", "1.2q", "-1", "equalizer", "7000", "1q", "-2.5"),
        *("compand", "0.02,0.25", "-60,-60,-30,-24,-12,-10,0,-8", "0", "-12"),
        *("gain", "2"),
    ]


def forward(sox, cancelled):
    """Send sox's output as W frames as it arrives, in whole samples: a read can end halfway through one.

    Stopping short of the end of the output kills sox: with nobody reading, it would block on a full pipe, and the
    main thread would then block for good writing audio to it.
    """
    held = b""
    is_drained = False
    try:
        while data := sox.stdout.read1(65536):
            data = held + data
            whole = len(data) - len(data) % 2
            data, held = data[:whole], data[whole:]
            if data:
                send(b"W", data, unless=cancelled)
        is_drained = True
    finally:
        if not is_drained:
            sox.kill()


def sox_failure(code, errors):
    """The message for a sox that failed: its exit code and the end of what it wrote to stderr."""
    errors.seek(0)
    tail = errors.read()[-500:].decode("utf-8", "replace").strip()
    return f"sox failed (exit {code}): {tail}" if tail else f"sox failed (exit {code})"


def speak(model, request, cancelled):
    """Make one request's speech, returning once every W frame of it is sent."""
    # A file, not a pipe: sox can warn at length, and an unread pipe would stop it.
    errors = tempfile.TemporaryFile()
    sox = subprocess.Popen(
        [os.environ.get("QUAIL_SOX", "sox"), "-q", *RAW, "-", "-t", "raw", "-", *effects(request["speed"])],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=errors,
    )
    reader = threading.Thread(target=forward, args=(sox, cancelled), daemon=True)
    try:
        reader.start()
        results = model.generate(
            request["text"],
            ref_audio=request["ref_audio"],
            ref_text=request["ref_text"],
            lang_code="english",
            stream=True,
            streaming_interval=0.5,
            verbose=False,
        )
        is_broken = False
        for result in results:
            audio = pcm16(np.asarray(result.audio, dtype=np.float32).reshape(-1))
            try:
                sox.stdin.write(audio)
                sox.stdin.flush()
            except BrokenPipeError:  # sox is gone: its exit code and stderr say why
                is_broken = True
                break
        with contextlib.suppress(BrokenPipeError):
            sox.stdin.close()
        reader.join()
        if sox.wait() or is_broken:
            raise RuntimeError(sox_failure(sox.returncode, errors))
    finally:
        # Still running means the request was cancelled or failed: nothing more of it may be sent.
        if sox.poll() is None:
            cancelled.set()
            sox.kill()
            sox.wait()
        with contextlib.suppress(BrokenPipeError):  # unwritten audio for a sox that is gone
            sox.stdin.close()
        if reader.ident:
            reader.join()
        errors.close()


def main():
    global in_flight
    sys.stdout = sys.stderr  # a library that prints must not break the frames
    signal.signal(signal.SIGINT, on_sigint)
    folder = Path(sys.argv[1])
    model, load_error = None, None
    try:
        # quail runs this with no network: a file missing from the folder must fail, not start a download.
        os.environ["HF_HUB_OFFLINE"] = "1"
        from mlx_audio.tts.utils import load_model

        model = load_model(folder)
    except Exception as e:  # noqa: BLE001 - reported to quail with each request
        load_error = f"the voice model in {folder} did not load: {e}"
    send(b"R")
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        cancelled = threading.Event()
        try:
            in_flight = cancelled
            if load_error:
                raise RuntimeError(load_error)
            speak(model, json.loads(line), cancelled)
            in_flight = None
            send(b"D")
        except KeyboardInterrupt:
            send(b"C")
        except Exception as e:  # noqa: BLE001 - report any failure to quail
            in_flight = None
            send(b"E", str(e).encode("utf-8", "replace"))


if __name__ == "__main__":
    main()
