/** CSS imports are bundled by esbuild into app.css; they export nothing. */
declare module '*.css';

/** A .wasm import is its bytes: esbuild's binary loader (scripts/web-build.mjs) inlines them. */
declare module '*.wasm' {
  const bytes: Uint8Array;
  export default bytes;
}
