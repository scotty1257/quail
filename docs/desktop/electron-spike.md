# Spike: quail's engine in Electron's utility process

Question: do `node:sqlite`, tree-sitter's WebAssembly and `SessionHub` run inside an Electron utility process? The
answer decides whether the desktop app forks the engine as a utility process or ships an official Node binary
(docs/desktop/bundling.md).

**Result: all three pass. Fork the engine as a utility process; no Node binary is needed.**

The launcher bundles what it needs into `dist/desktop-spike/`, so no build step comes first:

```
npx electron scripts/desktop-spike/main.mjs
```

| | |
| --- | --- |
| Electron | 45.7.0 |
| `process.versions.node` in the utility process | 24.23.0 |
| `execArgv` needed | none (`node:sqlite` needs no flag) |

| Check | Result | Detail |
| --- | --- | --- |
| `sqlite` | pass | WAL database opened in a temp folder, a row written and read back (`journal_mode wal`) |
| `wasm` | pass | `@vscode/tree-sitter-wasm` initialised; `const x = 1;` parsed with the TypeScript grammar, root node `program` |
| `hub` | pass | `SessionHub` from `src/desktop/hub.ts` (esbuild, `packages: 'external'`) constructed with the default config and a temp root |

## Notes for the later tasks

- Electron waits for an ES module main script to finish evaluating before it fires `ready`. A top-level
  `await app.whenReady()` therefore never returns and the app hangs silently. Start work from
  `app.whenReady().then(...)` instead.
- `electron`'s install script does not run under this repo's npm settings, so the binary downloads on the first
  `npx electron` run (about three minutes). Later runs use the cache in `~/Library/Caches/electron`.
- The probe checks that the engine starts, not that it runs a turn: a conversation against a model is Task 9's job.
