# Bundling the helper runtime (spike, issue #116)

## What the spike proves

A native Mac app launched from Finder has no developer PATH and no nvm or Homebrew. The app will start a bundled Node
process (the "helper"). This spike checks that a self-contained copy of Node, with quail's production dependencies,
can do the work quail needs when it is run from a relocated folder with a path that contains spaces and an
environment that holds only `PATH`.

The verifier (`scripts/spike/verify-bundle.mjs`) copies `dist/helper` to `$TMPDIR/quail spike bundle`, runs
`run.sh` through `spawnSync` with `env: { PATH: '/usr/bin:/bin' }` from a working directory named
`quail spike dir`, and checks:

- `sqlite`: `node:sqlite` opens a database in WAL mode, writes and reads a row.
- `wasm`: `@vscode/tree-sitter-wasm` initialises and parses `const x = 1;` with the TypeScript grammar, whose root
  node is `program`.
- `typescript`: the TypeScript package resolves inside the relocated bundle, not outside it.
- `spaces`: a file named `a file with spaces.txt` in the working directory is written and read back.
- `env`: the names of the environment variables the helper sees (values are never printed).

The verifier also records stderr and exits non-zero on any failed check, on a non-zero helper exit, or when the helper
prints no JSON.

## How to run it

```sh
node scripts/bundle-helper.mjs --node /path/to/official/node/bin/node
node scripts/spike/verify-bundle.mjs
```

`bundle-helper.mjs` takes the Node binary from `--node`, else from `QUAIL_HELPER_NODE`, else from the Node that runs
the script. The last is only a convenience for the spike, and it refuses a binary that links libraries outside the
system (see below).

## The staging recipe

`scripts/bundle-helper.mjs` removes `dist/helper` and then builds:

1. `dist/helper/node`: a copy of the chosen Node binary, mode 755.
2. `dist/helper/node_modules/`: the production dependency tree. The script starts from the `dependencies` and
   `optionalDependencies` of the root `package.json` and follows them transitively, resolving each name the way Node
   does (up through the `node_modules` folders). Each package directory it finds is copied at the same relative path.
   `devDependencies` are never followed.
3. `dist/helper/helper.mjs`: a copy of `scripts/spike/helper-stub.mjs`.
4. `dist/helper/run.sh`: `exec "$(dirname "$0")/node" "$(dirname "$0")/helper.mjs" "$@"`, mode 755.

It then prints the sizes of `node`, `node_modules` and the total.

### Why the Node binary must be official

The Node binary that Homebrew installs on the development Mac is a 132 KB launcher. It links `libnode` and other
libraries from outside the system:

```
/opt/homebrew/Cellar/node/26.13.0_2/bin/node
	@rpath/libnode.147.dylib
	/opt/homebrew/opt/llhttp/lib/libllhttp.9.4.dylib
	/opt/homebrew/opt/libuv/lib/libuv.1.dylib
	/opt/homebrew/opt/abseil/lib/libabsl_*.dylib   (about 20 more)
```

Copied alone, it aborts at launch with `dyld: Library not loaded: @rpath/libnode.147.dylib`. Copying the dylibs
would make the bundle depend on Homebrew's versions and layout, so the spike does not do it. The bundle uses an
official build from nodejs.org, which links only `/System/Library/Frameworks/*` and `/usr/lib/*`.
`bundle-helper.mjs` runs `otool -L` on the binary and refuses to stage any other link, with a message that names the
library:

```
/opt/homebrew/Cellar/node/26.13.0_2/bin/node links @rpath/libnode.147.dylib, so it can't run from a bundle. Pass --node with an official nodejs.org build (or set QUAIL_HELPER_NODE).
```

The official binary used here is `/Users/scotty/.hermes/tools/node-26.12.1-darwin-arm64/bin/node` (v26.12.1, 147 MB).
Its `otool -L` output lists only `CoreFoundation`, `Security`, `libc++` and `libSystem`. The Node project has already
signed it with the hardened runtime. The app will re-sign it with the app's Developer ID, which is still to be proved
(see below).

### An npm quirk found along the way

The first version of the recipe used `npm ls --omit=dev --all --parseable`. In this checkout that command exits 1 with
`ELSPROBLEMS` (dev-only packages reported as "extraneous") and marks 120 of 142 paths `EXTRANEOUS`, including
transitive runtime packages such as `@alcalzone/ansi-tokenize`, while it still lists dev-only tools such as
`@biomejs/cli-darwin-arm64`. Staging from that list copied the wrong set of packages. The recipe now walks
`package.json` instead, which does not depend on npm's marking. Measured, not assumed: the walk produces 92.8 MB of
`node_modules`, and the verifier passes on it.

## Measured sizes (this run)

Node: `v26.12.1`, the official nodejs.org build named above. `engines.node` is `>=22.13`.

| Part | Size |
| --- | --- |
| `node` | 144.1 MB (147,346,352 bytes) |
| `node_modules` (production walk) | 92.8 MB |
| total `dist/helper` | 236.8 MB |

The largest packages in `node_modules`, from `du -sk` (KB):

```
dist/helper/node_modules/@typescript/typescript-darwin-arm64   27132   (TypeScript 7 native compiler)
dist/helper/node_modules/@vscode/tree-sitter-wasm              21620
dist/helper/node_modules/es-toolkit                            18400
dist/helper/node_modules/typescript                             3600
dist/helper/node_modules/zod                                   8252
dist/helper/node_modules/highlight.js                          2664
```

The TypeScript native binary dominates the production tree. The official Node binary is 144 MB and is most of the
bundle.

## Node version and pin

The spike ran on Node v26.12.1 (official build). The development shell's own Node is v26.13.0 (Homebrew, rejected).
`package.json` says `engines.node` is `>=22.13`.

Recommendation: pin the bundled runtime to one exact official nodejs.org release, and check its SHA-256 against the
release's `SHASUMS256.txt` when staging. Bump the pin deliberately and rerun the verifier for each bump. The spike did
not verify checksums. That is an assumption the next step has to prove.

## Warnings on stderr

The verifier's stderr was empty on the successful run and on the negative run. Nothing in this spike produced an
`ExperimentalWarning` for `node:sqlite` on Node 26. Node 22 may print one; that has not been measured.

The failed Homebrew attempt printed only the dyld error above.

## TypeScript 7 and the language server

`dist/helper/node_modules/typescript` is version 7.0.2. It has no `lib/tsserver.js` and no tsserver anywhere in the
package. Its `bin/tsc` is a JavaScript launcher, and the compiler and language server are in the native package
`@typescript/typescript-darwin-arm64`.

`src/lsp/find.ts` expects exactly this. `nativeTsServer` and `quailTsServer` run `tsc --lsp --stdio` for TypeScript 7
(`quailTsServer` runs `node <quail's bin/tsc> --lsp --stdio`). `projectHasTsserver` says the older servers
(typescript-language-server, vtsls) need a tsserver, which TypeScript 7 does not have. So the bundle needs
`bin/tsc` and the native package, and it does not need `tsserver.js`. The spike did not start the LSP. That is not
verified yet.

## Still to prove when signed

These were not measured here. They are assumptions until each is tested in a signed, notarised build.

- The hardened runtime and the entitlements V8 needs (JIT, unsigned executable memory). The official binary carries the
  hardened runtime flag. Whether the re-signed copy still runs under our entitlements is unknown.
- Signing nested executables. The `node` binary and the native TypeScript compiler are Mach-O files inside the app.
  Each has to be signed before the app bundle is sealed.
- Apple Events attribution for `osascript`. A helper that runs `osascript` is attributed to the helper, not the app,
  unless the entitlements and TCC prompts say otherwise. Not tested.
- Microphone permission attribution. The permission prompt is attributed to the app that holds the entitlement, which
  may not be the helper. Not tested.
- Gatekeeper behaviour for a quarantined DMG. Not tested.
- A path under `/Applications`. This spike ran under the temp directory only.
- Nothing has been launched from Finder. The spike used `spawnSync` with a bare environment, which is close to a
  Finder launch but is not one.

## Files

- `scripts/bundle-helper.mjs`: stages `dist/helper`.
- `scripts/production-deps.mjs`: the `package.json` walk that picks the production packages, shared with the desktop
  app's package (`scripts/desktop-package.mjs`).
- `scripts/spike/helper-stub.mjs`: the stub helper that runs the five checks.
- `scripts/spike/verify-bundle.mjs`: copies, runs and reports.
