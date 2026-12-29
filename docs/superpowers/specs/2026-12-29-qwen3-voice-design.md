# Answers read aloud with a designed Qwen3-TTS voice

2026-12-29, owner request. Replaces Caramel-2 (2026-12-20).

## Why

The owner hates Caramel-2: it sounds stupid and it takes forever. Measured on the 48 GB Mac with a model loaded in
llama-server, Caramel-2 can't stream, so each sentence is silent until it's fully made: 4.2 s to the first sound on a
two-sentence answer. The goal is a voice the owner likes listening to, a cool, refined British personal assistant,
that starts speaking at once.

## What the owner chose (by ear, from a bake-off)

- **Model:** Qwen3-TTS 1.7B **Base**, 8-bit (`mlx-community/Qwen3-TTS-12Hz-1.7B-Base-8bit`, 3.1 GB), through
  mlx-audio 0.6.13. Base copies a voice from a short reference clip plus its transcript.
- **Voice:** "s1 Refined", designed once with Qwen3-TTS 1.7B VoiceDesign from this description and kept as a
  reference clip (about 8 s, 24 kHz):
  > A native British English-speaking woman in her early thirties with a soft, educated southern English accent.
  > Sophisticated, articulate and intelligent, with a rich, warm, resonant voice that is pleasant and easy on the ears.
  > Effortlessly cool and casual but polished, like a top-tier personal assistant. Clear, bright, steady voice with no
  > breathiness or whispering. Speaks in smooth, connected phrases with natural rhythm and no long or dramatic pauses.

  Transcript: "Hey, quick update. Your first meeting moved to ten and I already sent the notes over. The build
  finished fine, so nothing's waiting on you."
- **Delivery:** tempo 1.06× (pitch kept), any pause over 0.35 s cut to 0.35 s, and a gentle polish: high-pass 70 Hz,
  +2 dB at 180 Hz, −1 dB at 3.2 kHz, −2.5 dB at 7 kHz, light compression.

Bake-off numbers (Base copying a designed voice): first sound 0.3–1.2 s, made in 0.4–0.85 s per second of speech, so
it keeps ahead of playback. Peak memory about 4 GB beside the loaded LLM.

## Approaches

1. **Swap the model inside the existing helper (chosen).** `src/voice/quail_tts.py` stays a persistent subprocess
   with the same framing (R/W/D/E/C), now loading mlx-audio and the Base model and streaming W frames as audio is made.
   Everything above it (`/say`, Talk, the app, quail web) keeps working unchanged.
2. A separate TTS server (mlx-audio's OpenAI-compatible endpoint) that quail calls over HTTP. That's another port and
   another process to manage, for nothing quail needs.
3. Keep Caramel-2 as a second engine. The owner hates it; one engine is simpler.

## Design

- **Engine.** `[voice] engine = "qwen" | "say"`; `caramel` is removed, with its tones, voices and `bestOf`. `say`
  stays the fallback while the voice isn't set up.
- **Helper.** Loads the model once, then for each request streams `generate(text, ref_audio, ref_text,
  lang_code="english", stream=True)` through one sox process per request (`tempo -s`, `silence` for the pause cap,
  the polish EQ and compand) and sends sox's output as W frames as it arrives. SIGINT cancels as today.
- **Sample rate.** 24 kHz, the model's own rate, in place of the hard-coded 48 kHz. That halves each frame, so a
  200-character chunk fits the protocol's frame with room to spare (VOICE_LIMITS' comment changes to say so).
- **The voice file.** The reference clip and its transcript are committed to the repo (`assets/voice/refined.wav`,
  `refined.txt`), so the voice can't be lost or drift. `[voice] name` is the path to a reference clip (its `.txt`
  beside it); empty uses the committed one. Any clip plus transcript makes a new voice.
- **Settings.** `name` (above), `speed` (tempo, default 1.06, 0.8–1.3), `ttsModel` (empty uses the Hugging Face
  model above). `rate` stays for `say`.
- **Setup** (README and docs/guide/voice.md): one line that makes `voiceDir()/qwen3-tts/.venv` with uv and mlx-audio
  0.6.13 and downloads the model. sox becomes required for the neural voice (it already is for streaming playback).
- **Doctor.** Checks the venv, mlx-audio, the model, the reference clip and sox; says what to run when one is missing.
- **Quail app.** Packs the helper and the reference clip as it packs the helper today.
- **quail web on Fly.** Still no voice (MLX is Apple-Silicon-only); the startup log names Qwen3-TTS instead.

## Left to the builder

- How the TS side learns the sample rate (a constant, or carried in the R frame).
- Where the pause cap and polish live if streaming through sox leaves seams at chunk joins; fall back to processing
  each quail chunk whole.
- Tests use a fake helper as the Caramel ones do; one live test, skipped when the model isn't there.

## Not in scope

- Deleting the bake-off models from the Hugging Face cache, and the Caramel-2 folder: offered to the owner after this
  lands.
- A voice for quail web on Fly.
