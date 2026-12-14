# Talking to quail: voice in every surface

2026-12-14. The owner wants to talk to quail in the terminal, the Quail app and quail web, and wants it to sound
better than macOS `say`'s default voice.

## Decisions (owner, 2026-12-14)

- **Conversation mode.** A mic button in the composer turns speech into text. A Talk switch makes it hands-free:
  you speak, quail answers aloud, then it listens again.
- **Speech to text stays on the engine:** whisper.cpp on the Mac, and whisper.cpp built into the Fly image. Audio
  never leaves the engine for a third party.
- **Text to speech is Kokoro-82M** (int8, the `kokoro-int8-multi-lang-v1_0` package from sherpa-onnx, 186 MB),
  run in the engine through `sherpa-onnx-node`. One voice everywhere; `say` is the fallback on a Mac without the
  model.

## Measurements (48 GB Mac, 2026-12-14)

- Kokoro int8 loads in ~0.4 s. With 4 threads a 4.15 s sentence takes 2.17 s to make (RTF 0.52); with 1 thread,
  RTF 0.65. Speaking sentence by sentence, the first audio arrives ~1 s after the answer ends.
- sherpa-onnx 2.x dropped espeak: the Kokoro package must carry `lexicon-us-en.txt` (the v0.19 English package
  does not, and fails with "No lexicon available").
- The whisper model on the owner's Mac was the 15-byte text `Entry not found`. `quail doctor` called it fine
  because it only checked that the file existed. A real ggml file starts with the bytes `lmgg`.

## Design

### Engine (shared)

- `src/voice/tts.ts`: `resolveSpeech(config)` finds the Kokoro model (`[voice] ttsModel`, default
  `voiceDir()/kokoro-int8-multi-lang-v1_0`) and says how to get it when missing. `synthesize(text)` returns 16-bit
  mono PCM at 24 kHz. `sherpa-onnx-node` is loaded lazily, so a terminal that never speaks doesn't pay for it.
  `speechChunks(markdown)` = `speakable()` then split into sentences (long ones at commas), each ≤ 200 characters,
  so one chunk's WAV fits a frame.
- Settings under `[voice]`: `name` is now a Kokoro voice (default `af_heart`), `rate` is a speed (1.0), `engine`
  is `kokoro` | `say`, and `ttsModel` is a path.
- `resolveVoice` and `quail doctor` refuse a whisper model that doesn't start with `lmgg`. Doctor also checks the
  Kokoro model.

### Terminal

`/say` and `voice.speak` use Kokoro: each chunk is made and piped to sox `play` (raw PCM on stdin) while the next one
is made. Without the model on a Mac, it falls back to `say`.

### Protocol (1.5, capability `voice`)

The capability is offered only when whisper and Kokoro both resolve.

- `voice.transcribe.start {}` → `{ clipId }`. `voice.transcribe.append { clipId, data }` takes base64 chunks of a
  16 kHz mono 16-bit WAV, each ≤ 512 KiB, with the whole clip capped at `maxSeconds`.
  `voice.transcribe.finish { clipId }` → `{ text }`. `voice.transcribe.cancel { clipId }`. Clips are per client and
  are dropped when the client detaches.
- `voice.synthesize { text }` (≤ 200 characters; 300 overflowed a frame, measured 2026-12-14) → `{ wav }`, base64. The client pulls one chunk at a time and
  fetches one ahead: that gives backpressure, and cancelling is just "stop asking".
- The host-side `speak` hook (`say` on the Mac that runs the engine) goes away: the device the person holds plays
  the answer.
- A message sent from Talk mode carries `spoken: true`. The engine adds a line to that message's `<context>` block
  (never the system prompt, which must not change), asking for short spoken sentences with no tables or code unless
  asked.

### Browser client (Quail app and quail web)

- `web/src/voice/`: an AudioWorklet that captures the mic and resamples to 16 kHz; a WAV encoder; an energy-based
  end-of-speech detector (speech, then 900 ms of quiet); and a player queue on an `AudioContext`. The pure parts
  (resampler, encoder, detector, sentence queue) are tested.
- The composer gets a mic button for push-to-talk: tap to start, tap again or press Enter to stop, Esc to cancel.
  The text lands at the cursor for editing.
- A Talk switch loops: listen → transcribe → send (spoken) → speak the answer → listen again. While quail speaks,
  the mic is closed (no echo); tapping the bird or pressing Esc stops it and listens. An approval card pauses the
  loop until it is answered.
- A "Read answers aloud" setting replaces `voice.speak` for the browser.
- The CSP gains `media-src 'self' blob:` and `worker-src 'self'` for the worklet module.

### Quail app (Electron)

Allow the `media` permission (audio only) for `quail://app`. Add `NSMicrophoneUsageDescription` and the
`com.apple.security.device.audio-input` entitlement to the package. docs/desktop/app.md stops saying the app asks
for no microphone.

### Fly image

The build stage compiles `whisper-cli` (whisper.cpp at a pinned tag, CPU only) and downloads `ggml-base.en.bin` and
the Kokoro package, checking each file's SHA-256. The run stage copies them to `/app/voice` and sets
`QUAIL_VOICE_DIR`. The image grows by about 350 MB. Measure RTF on shared-cpu-2x after deploy; if it is above 1,
try 2 threads and `speed` 1.1, then a bigger VM.

## Work items (in order; 3–5 can run in parallel once 2 lands)

1. Whisper model check (`lmgg`) in `resolveVoice` and doctor. *Bug fix.*
2. `src/voice/tts.ts`, config keys, doctor's Kokoro check, terminal `/say` on Kokoro with the `say` fallback.
3. Protocol 1.5 `voice` intents and capability in the hub; remove the host speak hook; the `spoken` context line.
4. Browser client: mic button, player, Talk mode, setting, CSP.
5. Electron microphone permission and entitlements.
6. Dockerfile and deploy docs; README, CHANGELOG, browser-contract rows.
