import { crc32, inflateRawSync } from 'node:zlib';
import { EXPORT_AGAIN, MAX_TRIANGLES, ModelError } from '../mesh';
import { excerpt } from './assemble';

/**
 * The largest zip entry quail unpacks: 100 bytes a triangle at MAX_TRIANGLES, so 500 MB. A 3MF model part spends
 * about 50 bytes on each `<triangle v1 v2 v3/>` and, a closed mesh having about half as many vertices as triangles,
 * about 30 on its share of `<vertex x y z/>`; 100 leaves room for indentation and long numbers. It is also under V8's
 * longest string (about 512 MiB), so the part decodes as one string.
 */
export const MAX_ENTRY_BYTES = 100 * MAX_TRIANGLES;

const END_SIGNATURE = 0x06054b50;
const END_BYTES = 22;
const ZIP64_LOCATOR = 0x07064b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const CENTRAL_BYTES = 46;
const LOCAL_SIGNATURE = 0x04034b50;
const LOCAL_BYTES = 30;
/** The longest zip comment, so the end record is within this many bytes of the end. */
const MAX_COMMENT = 0xffff;

/** One file listed in a zip's central directory. Sizes and offsets come from here, never from the local header. */
export interface ZipEntry {
  name: string;
  flags: number;
  method: number;
  crc: number;
  compressedSize: number;
  size: number;
  localOffset: number;
}

const view = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

function damaged(name: string, detail: string): ModelError {
  return new ModelError(`${name} isn't a valid 3MF package: ${detail}. ${EXPORT_AGAIN}`);
}

/**
 * The entries a zip archive lists in its central directory. Refuses, as a ModelError naming `name`, an archive with
 * no end record, a ZIP64 or multi-disk archive, and a directory that lies outside the file or runs past its end.
 */
export function zipEntries(bytes: Uint8Array, name: string): ZipEntry[] {
  const data = view(bytes);
  const end = endRecord(bytes, data);
  if (end < 0) throw damaged(name, 'it has no zip directory at its end, so it is not a zip archive or is truncated');
  const count = data.getUint16(end + 10, true);
  const size = data.getUint32(end + 12, true);
  const offset = data.getUint32(end + 16, true);
  const zip64 = end >= 20 && data.getUint32(end - 20, true) === ZIP64_LOCATOR;
  if (zip64 || count === 0xffff || size === 0xffffffff || offset === 0xffffffff) throw zip64Refusal(name);
  if (data.getUint16(end + 4, true) !== 0 || data.getUint16(end + 6, true) !== 0) {
    throw damaged(name, 'it is split across several files');
  }
  if (offset + size > end) throw damaged(name, 'its zip directory lies outside the file');
  const entries: ZipEntry[] = [];
  for (let at = offset, i = 0; i < count; i++) {
    if (at + CENTRAL_BYTES > offset + size || data.getUint32(at, true) !== CENTRAL_SIGNATURE) {
      throw damaged(name, 'its zip directory is damaged');
    }
    const nameBytes = data.getUint16(at + 28, true);
    const next = at + CENTRAL_BYTES + nameBytes + data.getUint16(at + 30, true) + data.getUint16(at + 32, true);
    if (next > offset + size) throw damaged(name, 'its zip directory is damaged');
    entries.push({
      name: new TextDecoder().decode(bytes.subarray(at + CENTRAL_BYTES, at + CENTRAL_BYTES + nameBytes)),
      flags: data.getUint16(at + 8, true),
      method: data.getUint16(at + 10, true),
      crc: data.getUint32(at + 16, true),
      compressedSize: data.getUint32(at + 20, true),
      size: data.getUint32(at + 24, true),
      localOffset: data.getUint32(at + 42, true),
    });
    at = next;
  }
  return entries;
}

/**
 * Where the end-of-central-directory record starts: the last signature whose record, with its comment, reaches exactly
 * the end of the file (so a fake record inside a comment is passed over), searching back over at most a whole
 * comment; -1 if nowhere.
 */
function endRecord(bytes: Uint8Array, data: DataView): number {
  const last = bytes.byteLength - END_BYTES;
  for (let at = last; at >= 0 && at >= last - MAX_COMMENT; at--) {
    if (data.getUint32(at, true) !== END_SIGNATURE) continue;
    if (at + END_BYTES + data.getUint16(at + 20, true) === bytes.byteLength) return at;
  }
  return -1;
}

function zip64Refusal(name: string): ModelError {
  return new ModelError(`${name} is a ZIP64 archive, which quail doesn't read. ${EXPORT_AGAIN}`);
}

/**
 * The bytes of one entry: copied when stored, inflated (never past its declared size) when deflated, then checked
 * against its declared size and CRC. Refuses encrypted entries, other compression methods, ZIP64 sizes, an entry
 * declaring more than MAX_ENTRY_BYTES, and one whose data lies outside the file.
 */
export function readZipEntry(bytes: Uint8Array, entry: ZipEntry, name: string): Uint8Array {
  if (entry.flags & 1) {
    throw new ModelError(
      `${name} has an encrypted entry (${excerpt(entry.name)}), which quail can't read without a password. ` +
        'Export it again without encryption.',
    );
  }
  if (entry.method !== 0 && entry.method !== 8) {
    throw new ModelError(
      `${name} compresses ${excerpt(entry.name)} with zip method ${entry.method}, and quail reads only stored and deflated ` +
        `entries. ${EXPORT_AGAIN}`,
    );
  }
  if ([entry.size, entry.compressedSize, entry.localOffset].includes(0xffffffff)) throw zip64Refusal(name);
  if (entry.size > MAX_ENTRY_BYTES) {
    throw new ModelError(
      `${name}: its entry ${excerpt(entry.name)} declares ${entry.size.toLocaleString('en-US')} bytes, and quail reads ` +
        `entries of up to ${MAX_ENTRY_BYTES.toLocaleString('en-US')} bytes. Simplify the model and open it again.`,
    );
  }
  const data = view(bytes);
  const local = entry.localOffset;
  if (local + LOCAL_BYTES > bytes.byteLength || data.getUint32(local, true) !== LOCAL_SIGNATURE) {
    throw damaged(name, `its entry ${excerpt(entry.name)} is missing from where the directory says it is`);
  }
  const start = local + LOCAL_BYTES + data.getUint16(local + 26, true) + data.getUint16(local + 28, true);
  if (start + entry.compressedSize > bytes.byteLength) {
    throw damaged(name, `its entry ${excerpt(entry.name)} runs past the end of the file`);
  }
  const packed = bytes.subarray(start, start + entry.compressedSize);
  const unpacked = entry.method === 0 ? packed : inflate(packed, entry, name);
  if (unpacked.byteLength !== entry.size) {
    throw damaged(
      name,
      `its entry ${excerpt(entry.name)} is ${unpacked.byteLength} bytes where it declares ${entry.size}`,
    );
  }
  if (crc32(unpacked) !== entry.crc) throw damaged(name, `its entry ${excerpt(entry.name)} fails its checksum`);
  return unpacked;
}

function inflate(packed: Uint8Array, entry: ZipEntry, name: string): Uint8Array {
  try {
    // At least 1: zlib refuses a limit of 0, and an entry that inflates to 1 byte where it declares 0 is refused after.
    return inflateRawSync(packed, { maxOutputLength: Math.max(entry.size, 1) });
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ERR_BUFFER_TOO_LARGE') {
      throw damaged(name, `its entry ${excerpt(entry.name)} inflates to more than the ${entry.size} bytes it declares`);
    }
    throw damaged(name, `its entry ${excerpt(entry.name)} can't be inflated`);
  }
}
