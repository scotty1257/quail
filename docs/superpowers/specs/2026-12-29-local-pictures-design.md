# Pictures drawn on this Mac: design

2026-12-29, owner request: "generate images with chatrlabs/Qwen-Image-2.1-Uncensored-Omni-Quantized inside of quail
(ZERO censoring)", then "run with it, i want some desktop app ui of course". The engine and `/image` were approved as
described in the conversation. The page in the app is the lead's design, delegated by the second message; lines marked
**(my call)** are the author's to change. [The mockup](2026-12-29-local-pictures-mockups/index.html) is part of it.

## Intent

Describe a picture and get it, drawn on this Mac by a model that refuses nothing, with nothing sent anywhere. No part of
quail reads, rewrites, filters or judges the description.

## What the hand trial showed (M5 Pro, 48 GB, other work running)

stable-diffusion.cpp `master-1352-400a530`, the v0.2 Q8_0 build, the 8-step Turbo add-on (all 448 tensors applied).

| What | Measured |
|---|---|
| 1024 × 1024, 8 steps, cold start included | 65 s |
| 832 × 1248 with lettering, 8 steps | 52 s; the lettering was right |
| Edit at 768 × 768 | 34 to 46 s (148 s at 1024 before the memory settings below) |
| Best: 35 steps, CFG 5 | 353 s for the steps, about 6 minutes in all; 9 when the Mac was starved for memory, for the whole decode below |
| Stop | 9 s to take effect |

- **`flow_shift` must be 2.0** (the author of the model uses `ModelSamplingFlux` 0.6935, and e^0.6935 = 2.0).
  stable-diffusion.cpp's own default leaves edits oversaturated and barely edited.
- **The chat model stays loaded.** With `--params-backend te=disk,vae=disk` the text encoder leaves memory once it has
  read the prompt. The system's free memory fell from 68% to 45% while drawing, and to 23% for the last few seconds.
  With `--weight-residency-ttl` it was back at 67% within 14 s of the end. This replaces "unload the chat model first"
  from the conversation. The chat model was loaded but idle in the trial.
- **The picture is decoded in tiles** of 512 points with a quarter's overlap: 2.6 GB of working memory in place of 10.4 GB, and
  7 to 8 s in place of 11. Decoding whole took 182 s once, with the Mac at 9% free memory.
- Without the memory settings the second request failed for memory.
- An add-on file must be a real file inside `--lora-model-dir`: a symlink that leads out of it is refused.

## What there is

1. **`/image <words>`** in the terminal and the app. The words go to the image model exactly as typed.
   `--portrait`, `--landscape`, `--best` before the words; `@file` names a picture to edit. The picture shows in the
   transcript. Neither it nor the words enter the conversation, so the chat model never sees them; the command says so.
   After a conversation is reopened, the picture is on the Pictures page and not in the transcript **(my call)**.
2. **`generate_image`**, the model's tool, draws here too. It no longer costs money or sends anything, so it asks
   nothing. The chat model writes this prompt and may soften it; that is what `/image` is for.
3. **The Pictures page** in the Quail app, in the sidebar after Projects:
   - A box for the description; a picture to edit (picked, dropped or pasted); Square, Portrait or Landscape; Quick or
     Best; Draw (⌘↵).
   - The one being drawn: its preview sharpening step by step, the step, the time left, Stop. More can be asked for
     meanwhile; they wait in line.
   - Every picture drawn on this Mac, newest first. Hover or focus shows its words with Edit, Draw again and a menu.
   - A picture opened: large, its words, when, size, quality and seed; Edit this picture, Draw again (same words, new
     seed), Copy, Save as…, Delete (asks first).
   - Before the model files are there: what is missing, and the steps in docs/guide/pictures.md.

## The rules that matter

- **No filter, and no second reader.** The words are passed on byte for byte. No refusal text, no prompt rewriting, no
  classifier.
- **Never sent out by surprise.** On the Mac, with local pictures on, a missing file or a failed drawing is an error that
  says what to fix. It never falls back to OpenRouter. `[images] local = false` uses OpenRouter as before, and quail on
  Fly always does.
- **The library** is `pictures/` in quail's data folder, readable only by the owner: `<date>-<id>.png` with a
  `<id>.json` beside it (words, shape, size, quality, seed, source, when, how long). It never syncs, it counts as
  quail's own private data, and the picture files carry no embedded prompt (`embed_image_metadata: false`).
  `generate_image` also saves in the project's `.quail/images/`, as today, so the model can use the file.
- **The page and `/image` are for who is at the Mac**: a browser on quail web is refused, as for schedules.
- **The server** is `sd-server`, started on the first drawing as a child of the quail that draws, listening on a unix
  socket in a private temporary folder: no port, so no web page can reach it. It stops 10 minutes after the last
  drawing and when quail ends. One drawing at a time in each quail.

## Settings

`[images]`: `local` (true), `server` (`~/models-image/stable-diffusion.cpp/app/sd-server`), `model`
(`~/models-image/qwen-image-2.1-omni`, a folder holding `diffusion-Q8_0.gguf`, `text-encoder-Q8_0.gguf`,
`vision-F16.gguf`, `vae.safetensors` and `loras/turbo-8step.safetensors`). Outside `~/models`, whose router would list
them as chat models. `imageModel` keeps naming the OpenRouter model.

| | Steps | CFG | Negative | Add-on |
|---|---|---|---|---|
| Quick | 8 | 1 | empty | turbo-8step at 1 |
| Best | 35 | 5 | one space | none |

Both: `er_sde`, `simple`, `flow_shift` 2.0, tiles of 512 with 0.25 overlap. Square 1024 × 1024, portrait 832 × 1248, landscape 1248 × 832. An edit keeps
its picture's proportions at about one megapixel, sides divisible by 32.

## Approaches

| | Trade-off |
|---|---|
| **stable-diffusion.cpp's server (picked)** | One native program, no Python; progress, previews and cancel over HTTP |
| ComfyUI | What the model's author tests with; a Python app with its own page to install and keep running |
| Diffusers or mflux in Python | mflux has no build of this model; Diffusers' quantized builds are for NVIDIA |

## What would make it a failure

- The words changed, refused or sent anywhere.
- The chat model pushed out of memory, or a conversation's cache lost.
- A picture that can't be found again.

## Not in this version

Several pictures at once, inpainting a marked area, video, other image models, pictures on quail web or the iPhone.

## Licence

The model is under `qwen-research`: read it before any commercial use.
