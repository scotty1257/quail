# quail web on Fly.io: the engine in a Linux container, on a remote model, serving the owner's browser.
# docs/web/deploy.md has the steps. Only /data (the Fly volume) is writable at run time.

# Build: the app bundle, the browser client and the launcher, with the dev dependencies esbuild needs.
FROM node:22-slim AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

# Speech to text: whisper.cpp's whisper-cli at a pinned tag, CPU only. GGML_NATIVE=OFF builds for a generic x86-64
# with AVX2, FMA and F16C (every Fly host has them) instead of this builder's CPU. Static libraries and no OpenMP
# leave one binary that needs only libc and libstdc++, which the run stage already has. make is cmake's generator and
# ca-certificates lets git fetch over https.
FROM node:22-slim AS whisper
ARG WHISPER_CPP_TAG=v1.9.6
ARG WHISPER_CPP_COMMIT=96ec4d9823e9d0211944172da35f9f29134af990
RUN apt-get update \
  && apt-get install -y --no-install-recommends cmake g++ make git ca-certificates \
  && rm -rf /var/lib/apt/lists/*
RUN git clone --depth 1 --branch "$WHISPER_CPP_TAG" https://github.com/ggml-org/whisper.cpp /whisper.cpp \
  && test "$(git -C /whisper.cpp rev-parse HEAD)" = "$WHISPER_CPP_COMMIT"
WORKDIR /whisper.cpp
RUN cmake -B build -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF -DGGML_NATIVE=OFF \
    -DGGML_SSE42=ON -DGGML_AVX=ON -DGGML_AVX2=ON -DGGML_BMI2=ON -DGGML_FMA=ON -DGGML_F16C=ON \
    -DGGML_OPENMP=OFF -DWHISPER_BUILD_TESTS=OFF \
  && cmake --build build --config Release --target whisper-cli -j "$(nproc)" \
  && strip build/bin/whisper-cli

# The voice models, each checked against its SHA-256: whisper's English base model (speech to text) and Kokoro int8
# (text to speech). Kokoro keeps what sherpa-onnx 1.x reads for English: the lexicons, and espeak-ng-data for the
# words they lack (numbers, plurals, names); the zh lexicon, fst rules and dict are for Chinese.
FROM node:22-slim AS voice
ARG WHISPER_MODEL_SHA256=a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002
ARG KOKORO_SHA256=72c347230107ef8a31098ec4d468a605244beef5f1ed00db97efa13518800653
RUN apt-get update \
  && apt-get install -y --no-install-recommends curl ca-certificates bzip2 \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /voice
RUN curl -fL -o ggml-base.en.bin https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en.bin \
  && echo "$WHISPER_MODEL_SHA256  ggml-base.en.bin" | sha256sum -c - \
  && curl -fL -o kokoro.tar.bz2 \
    https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kokoro-int8-multi-lang-v1_0.tar.bz2 \
  && echo "$KOKORO_SHA256  kokoro.tar.bz2" | sha256sum -c - \
  && tar xjf kokoro.tar.bz2 \
    kokoro-int8-multi-lang-v1_0/model.int8.onnx kokoro-int8-multi-lang-v1_0/voices.bin \
    kokoro-int8-multi-lang-v1_0/tokens.txt kokoro-int8-multi-lang-v1_0/lexicon-us-en.txt \
    kokoro-int8-multi-lang-v1_0/lexicon-gb-en.txt kokoro-int8-multi-lang-v1_0/LICENSE \
    kokoro-int8-multi-lang-v1_0/espeak-ng-data \
  && rm kokoro.tar.bz2

# Run: production dependencies, the built dist/ and the entry script, as a user that owns nothing but /data.
# git gets the GITHUB_TOKEN secret for https://github.com only (a clone may name any https host), so a clone or push
# of the owner's private repositories works without a token in any URL.
FROM node:22-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends git ripgrep ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && useradd --create-home --home-dir /home/quail --shell /usr/sbin/nologin quail \
  && mkdir /data && chown quail:quail /data \
  && git config --system credential.https://github.com.helper \
    '!f() { test "$1" = get && test -n "$GITHUB_TOKEN" && echo username=x-access-token && echo "password=$GITHUB_TOKEN"; }; f'
WORKDIR /app
COPY package.json package-lock.json ./
# node-pty (optional) runs the desktop app's terminal only; quail web never opens a shell, and its 60 MB of Windows
# prebuilds have no place in the image.
RUN npm ci --omit=dev --ignore-scripts && rm -rf node_modules/node-pty && npm cache clean --force
COPY --from=build /src/dist ./dist
COPY scripts/cloud-entry.mjs ./scripts/cloud-entry.mjs
# Voice: audio arrives from the browser as WAV, so there is no recorder (sox, ffmpeg) here. sherpa-onnx-node's
# linux-x64 package carries onnxruntime and needs only libc and libstdc++, which node:22-slim has.
COPY --from=whisper /whisper.cpp/build/bin/whisper-cli /usr/local/bin/whisper-cli
COPY --from=voice /voice /app/voice

ENV NODE_ENV=production \
  QUAIL_CLOUD=1 \
  QUAIL_DEVICE=cloud \
  QUAIL_CONFIG_DIR=/data/config \
  QUAIL_DATA_DIR=/data/share \
  QUAIL_PROJECTS_DIR=/data/projects \
  QUAIL_VOICE_DIR=/app/voice \
  HOME=/data/home

USER quail
EXPOSE 8080
CMD ["node", "scripts/cloud-entry.mjs"]
