import { EXPORT_AGAIN, ModelError } from '../mesh';
import { excerpt } from './assemble';

/** 'glTF', 'JSON' and 'BIN\0' as the little-endian uint32s a .glb stores. */
const GLB_MAGIC = 0x46546c67;
const JSON_CHUNK = 0x4e4f534a;
const BIN_CHUNK = 0x004e4942;
const GLB_HEADER_BYTES = 12;
const CHUNK_HEADER_BYTES = 8;

/** A JSON object from the file, whose every field is still unchecked. */
export type Json = Record<string, unknown>;

export const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
export const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** The refusal of a damaged glTF: what is wrong, then the shared next step. */
export function damaged(name: string, detail: string): ModelError {
  return new ModelError(`${name} isn't a valid glTF file: ${detail}. ${EXPORT_AGAIN}`);
}

/**
 * A glTF's JSON and its buffers' bytes, from a binary .glb (a 12-byte header, then chunks of length, type and data:
 * JSON first, then BIN) or a .gltf, whichever the bytes are. Buffers come from the GLB's BIN chunk or from base64
 * `data:` URIs; a URI naming anything else is refused, so nothing outside the one file is ever read or fetched.
 */
export function readContainer(bytes: Uint8Array, name: string): { json: Json; buffers: Uint8Array[] } {
  const glb = bytes.byteLength >= 4 && view(bytes).getUint32(0, true) === GLB_MAGIC;
  const { json, bin } = glb ? splitGlb(bytes, name) : { json: parseJson(bytes, name), bin: undefined };
  return { json, buffers: list(json.buffers).map((buffer, i) => resolveBuffer(buffer, i, bin, name)) };
}

const view = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

function splitGlb(bytes: Uint8Array, name: string): { json: Json; bin?: Uint8Array } {
  const data = view(bytes);
  if (bytes.byteLength < GLB_HEADER_BYTES + CHUNK_HEADER_BYTES) {
    throw damaged(name, 'it ends inside its header, so it is probably truncated');
  }
  const version = data.getUint32(4, true);
  if (version !== 2)
    throw new ModelError(`${name} is glTF version ${version}, and quail reads glTF 2.0. ${EXPORT_AGAIN}`);
  const length = data.getUint32(8, true);
  if (length > bytes.byteLength) {
    throw damaged(
      name,
      `its header says ${length} bytes and the file has ${bytes.byteLength}, so it is probably truncated`,
    );
  }
  let json: Json | undefined;
  let bin: Uint8Array | undefined;
  for (let offset = GLB_HEADER_BYTES; offset + CHUNK_HEADER_BYTES <= length; ) {
    const size = data.getUint32(offset, true);
    const type = data.getUint32(offset + 4, true);
    const start = offset + CHUNK_HEADER_BYTES;
    if (start + size > length) throw damaged(name, `a chunk of ${size} bytes runs past the end of the file`);
    const chunk = bytes.subarray(start, start + size);
    if (!json) {
      if (type !== JSON_CHUNK) throw damaged(name, 'its first chunk is not its JSON');
      json = parseJson(chunk, name);
    } else if (type === BIN_CHUNK && !bin) bin = chunk;
    offset = start + size;
  }
  if (!json) throw damaged(name, 'it has no JSON chunk');
  return { json, bin };
}

function parseJson(bytes: Uint8Array, name: string): Json {
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw damaged(name, "its JSON can't be read");
  }
  if (!isObject(json)) throw damaged(name, 'its JSON is not an object');
  return json;
}

/** Buffer `i`'s bytes: the GLB's BIN chunk when it has no URI, or a base64 `data:` URI. */
function resolveBuffer(buffer: unknown, i: number, bin: Uint8Array | undefined, name: string): Uint8Array {
  const entry = isObject(buffer) ? buffer : {};
  const length = entry.byteLength;
  if (!Number.isSafeInteger(length) || (length as number) < 0)
    throw damaged(name, `buffer ${i}'s length isn't a whole number`);
  const uri = entry.uri;
  let data = i === 0 && uri === undefined ? bin : undefined;
  if (typeof uri === 'string' && !/^data:/i.test(uri)) {
    throw new ModelError(
      `${name} keeps its data in another file (${excerpt(uri)}), and quail reads only the file it is given. ` +
        'Export the model as a single .glb file and open that.',
    );
  }
  if (typeof uri === 'string') {
    const comma = uri.indexOf(',');
    if (comma < 0 || !/;base64$/i.test(uri.slice(0, comma))) {
      throw damaged(name, `buffer ${i} is a data: URI that isn't base64, the only kind glTF exporters write`);
    }
    data = Buffer.from(uri.slice(comma + 1), 'base64');
  }
  if (!data || data.byteLength < (length as number)) throw damaged(name, `buffer ${i} has less data than it says`);
  return data.subarray(0, length as number);
}
