# Deploying quail web

`quail web` runs on Fly.io: one always-on machine with a volume, on a remote model (OpenRouter), at your own domain.
Its memory database is the home the Mac syncs to. Everything here is billed or outward-facing, so it is a list of
steps to run yourself, in order.

## What the image is

- `node:22-slim` with `git`, `ripgrep` and `ca-certificates`, running as the user `quail`, plus the voice files
  below.
- Only `/data`, the Fly volume, is writable: `QUAIL_CONFIG_DIR=/data/config`, `QUAIL_DATA_DIR=/data/share`,
  `QUAIL_PROJECTS_DIR=/data/projects` and `HOME=/data/home`.
- `scripts/cloud-entry.mjs` writes `/data/config/config.toml` on the first boot only: every mode on
  `openrouter/$QUAIL_CLOUD_MODEL`, no local server, no macOS sandbox, memory saved automatically. Edit it on the
  volume afterwards; later boots keep it.
- There is no `sandbox-exec` on Linux. The container is the boundary, and auto mode says so when you turn it on.
  Every command still asks first unless you switch auto on.
- On a deploy, Fly sends SIGTERM. quail stops each running turn, saves every conversation (an interrupted reply is
  marked as interrupted), spends up to 10 seconds remembering what was just said, and exits within `kill_timeout`.

## Voice

The image carries everything voice needs, so the browser's mic button and Talk mode work without setup:

- `/usr/local/bin/whisper-cli`: whisper.cpp v1.9.6 built for a generic x86-64 CPU (AVX2), one static binary.
- `/app/voice/ggml-base.en.bin`: whisper's English base model (148 MB), for speech to text.
- `/app/voice/kokoro-int8-multi-lang-v1_0/`: the Kokoro int8 voice (174 MB: the English lexicons and
  espeak-ng-data for words they lack), for text to speech through `sherpa-onnx-node`, whose linux-x64 package (33 MB)
  ships its own onnxruntime.
- `QUAIL_VOICE_DIR=/app/voice` points quail there, off the volume: a deploy updates the models and they take no
  volume space.

Together they add about 355 MB to the image (estimated from the file sizes: the image hasn't been built on the
Mac, which has no Docker). Both model downloads are checked against a SHA-256 in the Dockerfile, so a changed or
failed download fails the build.

The browser records the microphone and sends the audio over the signed-in WebSocket. It is transcribed inside the
container by `whisper-cli`, and speech is made there by Kokoro: no audio goes to OpenRouter or any other service.
There is no recorder (sox, ffmpeg) in the image, because the audio always comes from the browser.

After a deploy, check it:

```sh
fly ssh console --user quail -C "whisper-cli --help"
fly ssh console --user quail -C "ls -l /app/voice /app/voice/kokoro-int8-multi-lang-v1_0"
fly ssh console --user quail -C "node /app/dist/quail.js doctor"
```

Then press the mic in the browser and say a sentence. On shared-cpu-2x, if speech comes slower than it plays
(the reply stutters between sentences), try 2 threads and `rate = 1.1` under `[voice]`, then a bigger VM.

## First deploy

1. Pick the address the browser will use. Passkeys are bound to its host name, so changing it later means enrolling
   again. Put it in `fly.toml` as `QUAIL_WEB_ORIGIN` (`https://quail.fly`), and change `app` to your app's name.
2. Create the app and its volume (same region as `primary_region`):

   ```sh
   fly launch --no-deploy --copy-config
   fly volumes create quail_data --size 5 --region <the region fly launch chose>
   ```

3. Give it the model key, as a secret, never in `fly.toml`:

   ```sh
   fly secrets set OPENROUTER_API_KEY=sk-or-…
   ```

   To clone and push private GitHub repositories, add a fine-grained token with contents read and write on the
   repositories you want, and nothing else: `fly secrets set GITHUB_TOKEN=github_pat_…`. git hands it to
   github.com only.

   For web search, add a TinyFish key the same way: `fly secrets set TINYFISH_API_KEY=…`. Without one, quail web
   searches DuckDuckGo.

4. Deploy, then point your domain at it:

   ```sh
   fly deploy
   fly certs add quail.fly
   ```

   Add the DNS records `fly certs add` prints (a CNAME to `<app>.fly.dev`, or A and AAAA records), and wait for
   `fly certs show quail.fly` to say the certificate is issued.

5. Enrol your first device. The link works once, for ten minutes:

   ```sh
   fly ssh console --user quail -C "node /app/dist/quail.js web enroll"
   ```

   Open the link on the device, name it, and create the passkey. Repeat for each device. Run it as `quail`, so the
   database on the volume stays owned by the user the server runs as.

6. Check it:

   ```sh
   fly ssh console --user quail -C "node /app/dist/quail.js doctor"
   ```

   In the cloud the doctor also checks that the volume is writable and has room, that the origin is set, and that
   at least one passkey is registered. The browser's Health page runs the same checks.

## Later

- `fly deploy` ships a new version. Open conversations are saved first and reopen from their save, with a notice.
- `fly logs` shows the server's output.
- Choose the model in the browser: on the home page the Model picker follows Mode and Project in the composer's
  footer, and in a conversation the model's name under the composer opens the same picker (or type `/model`). Filter
  by lab, by input price or by typing, pick, then `/model save` keeps it for that mode.
- Share memory with the Mac: run `quail remote login https://quail.fly` there, open the link it prints in a
  signed-in browser, check the six letters match, and approve. Memory then syncs when the terminal starts, after
  each capture and on `/memory sync`; the cloud decides the order when both sides changed one memory.
- To remove a lost device, remove its passkey under Settings ▸ Passkeys, which also signs out what it signed in.
  Signed-in devices signs a device out and keeps its passkey. The last passkey can't be removed from a page; enrol
  another device first. Removing a passkey does not end sync tokens (from `quail remote login` or `quail web token`):
  check Signed-in devices and sign those out too, including any name you don't recognise.
