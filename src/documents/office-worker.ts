/**
 * The worker thread that reads one Office file (office.ts). openoffice.ts starts it, and ends it when the file takes
 * too long or too much memory.
 *
 * The build bundles it to dist/office-worker.js. Under vitest Node runs this file as it is (type stripping), and there
 * it needs help to follow quail's imports, which name no extension. So the readers have to keep to types that Node can
 * strip: no parameter properties and no enums.
 *
 * In: workerData `{ bytes, name }`. Out: one message, an `OfficeReply`.
 */
import module from 'node:module';
import { parentPort, workerData } from 'node:worker_threads';
import type { DocumentText } from './text';

/** The document, none when the file isn't one, or why it can't be read. */
export type OfficeReply = { document?: DocumentText } | { problem: string };

if (import.meta.url.endsWith('.ts'))
  module.registerHooks({
    resolve: (name, context, next) => next(/^\.\.?\/[^.]*$/.test(name) ? `${name}.ts` : name, context),
  });

const { readOffice } = await import('./office');
const { DocumentError } = await import('./text');

function reply({ bytes, name }: { bytes: Uint8Array; name: string }): OfficeReply {
  try {
    return { document: readOffice(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), name) };
  } catch (e) {
    if (e instanceof DocumentError) return { problem: e.message };
    throw e;
  }
}

parentPort?.postMessage(reply(workerData));
