# Building, checking and deploying

Every build, check and deploy is an `npm run` script. This page lists them all and says when to use each. The
details live in the page each section links to.

## What you need

- Node 22.13 or later, and `npm ci` once after cloning or pulling (`npm run build:all` runs it for you when
  `node_modules` is older than `package-lock.json`).
- On a Mac, the Command Line Tools (`xcode-select --install`): the build compiles `dist/quail-disclaim`, which starts MCP
  servers without quail's permissions, with their `cc`.
- For the desktop app: macOS. The Electron download is cached in `~/Library/Caches/electron` the first time.
- For the SwiftUI app only: a full Xcode in `/Applications` (the Command Line Tools lack SwiftUI's macro plugin).
- For deploying: `flyctl` (`brew install flyctl`) signed in with `fly auth login`. Docker is not needed: the image is
  built on Fly's remote builder.

## The commands

| Command | What it does |
| --- | --- |
| `npm run build` | Builds the CLI (`dist/quail.js`), the desktop helper, the CAD worker and the web client (`dist/web`). |
| `npm run build:all` | Builds everything: the above plus, on a Mac, the packaged desktop app. Installs dependencies first if stale. |
| `npm run dev` | Builds, then starts `quail` from the checkout. |
| `npm run web` | Builds, then runs `quail web` locally at http://localhost:4318. |
| `npm run check` | The definition of done: Biome, `tsc` for the engine, web client and Electron, then the full vitest suite. |
| `npm run fix` | Applies Biome's formatting and safe lint fixes. |
| `npm run format` / `npm run lint` | Biome's formatter or linter on its own. |
| `npm run typecheck` | `tsc` for the engine only (`check` also covers `web/` and `electron/`). |
| `npm test` / `npm run test:watch` | The vitest suite once, or watching for changes. |
| `npm run version:check` | Checks the README banner, the newest CHANGELOG section and the MCP client agree with `package.json`. |
| `npm run desktop` | Runs the desktop app from the checkout, without packaging. |
| `npm run desktop:build` | Builds the desktop app's bundles without running or packaging them. |
| `npm run desktop:app` | Builds and packages `dist/Quail-darwin-arm64/Quail.app`, signed. |
| `npm run desktop:smoke` | Runs the packaged app headless against a fake model; prints `smoke: ok`. |
| `npm run desktop:default-markdown` | Makes Quail the Mac's default app for `.md` files (once, after a build). |
| `npm run mac:app` | Builds the SwiftUI app the desktop app replaces (`dist/Quail.app`). |
| `npm run deploy` | Runs `npm run check`, then `fly deploy --remote-only`. |
| `npm run deploy:status` | `fly status` and the health checks of the deployed machine. |
| `npm run deploy:logs` | Follows the deployed server's output. |
| `npm run deploy:doctor` | Runs `quail doctor` inside the deployed machine. |
| `npm run deploy:enroll` | Prints a one-time link to enrol a device's passkey on the deployed site. |
| `npm run icon` | Redraws `web/icon.svg`, the favicon the Mac app's icon is also drawn from, from the logo in `web/src/logo.ts`. |
| `npm run parity` | Regenerates `docs/parity/` (see [architecture.md](architecture.md)). |

Arguments after `--` go to the script, as in `npm run build:all -- --check`.

## The CLI

```sh
npm ci
npm run build
npm link          # puts `quail` on your PATH; it runs this checkout's dist/quail.js
```

`npm link` is needed once: later builds replace `dist/` in place. Undo it with `npm unlink -g quail`.

## Everything at once: `build:all`

```sh
npm run build:all                          # CLI, web client and, on a Mac, the desktop app
npm run build:all -- --check               # run npm run check first and stop if it fails
npm run build:all -- --no-mac              # the CLI, helper and web client only
npm run build:all -- --swift               # also the SwiftUI app (needs Xcode)
npm run build:all -- --bundle-node <node>  # a self-contained SwiftUI app with its own Node (implies --swift)
```

It ends by listing what it built, with sizes. Off macOS it builds the CLI and says it skipped the app.

## Checking a change

`npm run check` must be green before a commit lands on `main` (CLAUDE.md, "Definition of done"). Quail and the app can
stay open meanwhile: on a Mac, `npm test` and `npm run check` run the tests in a sandbox that can't write to your real
quail folders (`scripts/run-tests.mjs`). `npm test -- test/paths.test.ts` runs one file that way.

Vitest started by hand (`npm run test:watch`, `npx vitest`, `npm run parity`), a run inside another sandbox and a run on
Linux compare the folders before and after instead. Close quail for those: they fail when its settings or history
change while they run.

CI (`.github/workflows/ci.yml`) runs on every push: Biome, `tsc`, vitest and the build on Linux; the Fly image
build from a clean checkout; and `quail bench verify` against llama-server on macOS, which checks the cache prefix
holds on a real chat template.

## The desktop app

```sh
npm run desktop:app
npm run desktop:smoke
open dist/Quail-darwin-arm64/Quail.app
```

Make the "Quail Local Signing" certificate once so macOS keeps the app's permissions across rebuilds;
[desktop/app.md](desktop/app.md) has the steps and everything else about the app. The SwiftUI app it replaces is in
[desktop/swift-app.md](desktop/swift-app.md) and [desktop/bundling.md](desktop/bundling.md).

## quail web, locally

```sh
npm run web
```

This serves quail web at http://localhost:4318 on your usual config, keys and models. Enrol a passkey from another
terminal with `node dist/quail.js web enroll`.

## Deploying quail web

quail web runs on Fly.io as the app `quail-web` at https://quail.fly. The first deploy (app, volume, secrets,
certificate, first passkey) is a one-time list of steps in [web/deploy.md](web/deploy.md). After that:

```sh
npm run deploy           # check, then build the image on Fly and roll the machine
npm run deploy:status    # the machine and its /healthz check
npm run deploy:doctor    # quail doctor inside the machine: volume, origin, passkeys
npm run deploy:logs      # follow its output
```

A deploy stops each running turn and saves every open conversation before the machine restarts; they reopen from
the save. A device is enrolled with `npm run deploy:enroll`: open the link it prints on that device within ten
minutes.

## Releasing a version

quail isn't published. A version is a CHANGELOG section: move the `## [Unreleased]` entries under a new
`## [x.y.z]` heading, set the same version in `package.json` and the README banner, and run
`npm run version:check` (the suite runs it too).
