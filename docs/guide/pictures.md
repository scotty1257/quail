# Pictures

quail draws pictures on your Mac with
[Qwen-Image-2.1 Omni](https://huggingface.co/chatrlabs/Qwen-Image-2.1-Uncensored-Omni-Quantized), an uncensored model.
Your words go to it as you typed them. Nothing in quail filters or rewrites them, and neither they nor the picture leave
the Mac.

## Drawing

**`/image`** draws in the terminal and in the Quail app:

```
/image a barn owl in flight over a frosty field, golden light
/image --portrait --best a hand-painted shop sign that says "QUAIL & SONS"
/image --max --4mp a barn owl in flight, every feather sharp
/image @photo.jpg make it a moonlit night with falling snow
```

The options go before the words: `--portrait` or `--landscape`, `--best` or `--max`, and `--2mp` or `--4mp`. `@file` names a picture to edit, and the result keeps its
proportions. In the app, attach the picture instead; in the terminal, drop it in or paste it with `ctrl+v`. The chat
model sees neither the words nor the picture, so nothing it would object to matters. Press `esc` in the terminal, or
**Stop** in the app, to stop.

**The Pictures page** in the Quail app has the same choices, shows the picture sharpening as it is drawn, and keeps every
picture made on this Mac: open one to edit it, draw it again, copy it, save it or delete it. Pictures wait in line, and
one is drawn at a time.

**Asking in a chat** works too: the model calls `generate_image`, which also saves the picture in the project's
`.quail/images/`. The chat model writes that description and may soften it or refuse. `/image` never does.

## Quality and size

Any quality goes with any size and shape. Times are for a new square picture on an M5 Pro:

| | Steps | 1 MP (1024 × 1024) | 2 MP (1440 × 1440) | 4 MP (2048 × 2048) |
|---|---|---|---|---|
| Quick | 8 | 1 minute | 2 minutes* | 8 minutes |
| Best (`--best`) | 35 | 6 minutes | 17 minutes* | 1 hour* |
| Max (`--max`) | 35 | 6 minutes or more* | 17 minutes or more* | 1 hour or more* |

\* Worked out from the time of a step, not measured. An edit takes longer.

Size adds the most detail. Max is Best with the model's full-precision build (BF16 in place of Q8); how much better its
pictures look has not been compared. Going between Max and the others starts the picture server again.

The pictures are in `~/.local/share/quail/pictures/`, readable only by you, each with a small file that holds its
description and seed. They are never synced.

## Setting it up

It needs an Apple-silicon Mac, about 19 GB of disk (33 GB with Max) and [stable-diffusion.cpp](https://github.com/leejet/stable-diffusion.cpp).
`quail doctor` says what is missing.

```sh
mkdir -p ~/models-image/stable-diffusion.cpp/app ~/models-image/qwen-image-2.1-omni/loras
cd ~/models-image/stable-diffusion.cpp
curl -fLo sd.zip https://github.com/leejet/stable-diffusion.cpp/releases/download/master-1352-400a530/sd-master-400a530-bin-Darwin-macOS-26.7.3-arm64.zip
unzip -d app sd.zip
cd ~/models-image/qwen-image-2.1-omni
omni=https://huggingface.co/chatrlabs/Qwen-Image-2.1-Uncensored-Omni-Quantized/resolve/main/omni_v0.2
qwen=https://huggingface.co/Qwen/Qwen3-VL-8B-Instruct-GGUF/resolve/main
curl -fLo diffusion-Q8_0.gguf $omni/qwen-image-2.1-omni-v0.2-Q8_0.gguf
curl -fLo diffusion-BF16.gguf $omni/qwen-image-2.1-omni-v0.2-BF16.gguf   # 14 GB, only for Max
curl -fLo loras/turbo-8step.safetensors $omni/chatrlabs-omni-turbo-v0.2-8step-fp32.safetensors
curl -fLo text-encoder-Q8_0.gguf $qwen/Qwen3VL-8B-Instruct-Q8_0.gguf
curl -fLo vision-F16.gguf $qwen/mmproj-Qwen3VL-8B-Instruct-F16.gguf
curl -fLo vae.safetensors https://huggingface.co/Comfy-Org/Qwen-Image-2.1/resolve/main/vae/qwen_image_2.1_vae_bf16.safetensors
```

Keep the folder outside `~/models`, whose router would list the files as chat models. The add-on has to be a real file
in `loras/`, not a link.

## Settings

Under `[images]` in config.toml:

| Key | Default | |
|---|---|---|
| `local` | `true` | Draw on this Mac. `false` has `generate_image` use OpenRouter's `imageModel`, which costs money and sends the description there |
| `server` | `~/models-image/stable-diffusion.cpp/app/sd-server` | The program that draws |
| `model` | `~/models-image/qwen-image-2.1-omni` | The folder with the model's files |

With `local = true` a drawing that fails is an error. quail never sends it to OpenRouter instead. quail on Fly always uses
OpenRouter.

## Memory

The chat model stays loaded and answers while a picture is drawn, more slowly. quail starts the image model for the first
picture and lets it go after 10 minutes without one. Between pictures it holds almost no memory. While it draws it uses
up to about 10 GB, and more at 2 or 4 megapixels or at Max, which was not measured. On a Mac that is short of memory a picture takes several times as long: with two 20 GB chat models
loaded, a quick one took 3 to 7 minutes. `/unload` frees the chat model. If a picture fails for memory, close something
large and draw again.

## Licence

The model's licence is `qwen-research`. Read it before any commercial use.
