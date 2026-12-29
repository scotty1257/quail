/**
 * The worker threads of the engine, each bundled to a file of its own in dist/, because a worker runs a module by path.
 * Every engine bundle in dist/ finds them beside itself (src/util/workerfile.ts), so whatever ships one of those has to
 * ship these as well (package.json, scripts/desktop-package.mjs).
 */
export const WORKERS = [
  // Reads STEP, IGES and BREP parts through OpenCascade; its package (occt-import-js, with its .wasm) stays external.
  { entry: 'src/model3d/read/cad-worker.ts', file: 'cad-worker.js' },
  // Reads Word, Excel and PowerPoint files.
  { entry: 'src/documents/office-worker.ts', file: 'office-worker.js' },
];
