# quail web on Fly.io: the engine in a Linux container, on a remote model, serving the owner's browser.
# docs/web/deploy.md has the steps. Only /data (the Fly volume) is writable at run time.

# Build: the app bundle, the browser client and the launcher, with the dev dependencies esbuild needs.
FROM node:22-slim AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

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
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY --from=build /src/dist ./dist
COPY scripts/cloud-entry.mjs ./scripts/cloud-entry.mjs

ENV NODE_ENV=production \
  QUAIL_CLOUD=1 \
  QUAIL_DEVICE=cloud \
  QUAIL_CONFIG_DIR=/data/config \
  QUAIL_DATA_DIR=/data/share \
  QUAIL_PROJECTS_DIR=/data/projects \
  HOME=/data/home

USER quail
EXPOSE 8080
CMD ["node", "scripts/cloud-entry.mjs"]
