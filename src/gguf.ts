import { closeSync, openSync, readSync } from 'node:fs';

/**
 * Just enough of the GGUF header to answer two questions about a model before llama-server loads it: does it carry
 * multi-token-prediction (NextN) layers, which llama-server can draft with (`--spec-type draft-mtp`), and what is its
 * architecture (`general.architecture`), which decides whether Metal can run flash attention for it. Model files are 20 GB and more, and the tokenizer
 * arrays ahead of the key can be several MB, so the header is read in chunks and the read stops at the key.
 *
 * Layout (v2 and v3): magic `GGUF`, u32 version, u64 tensor count, u64 key/value count, then each pair as a
 * u64-length string key, a u32 type and the value. Little-endian throughout.
 */

const CHUNK = 64 * 1024;
/** Longer than any real key: a bigger length means the file isn't what it says. */
const MAX_KEY = 64 * 1024;
const MAX_KVS = 1_000_000;
/** Longer than any real architecture name (`qwen35`, `inkling2_loop`). */
const MAX_ARCH = 256;

const STRING = 8;
const ARRAY = 9;
/** Bytes per value of the fixed-size types: u8 i8 u16 i16 u32 i32 f32 bool (0–7), u64 i64 f64 (10–12). */
const FIXED_SIZE: Record<number, number> = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 };

/** Sequential reads from a file descriptor through a chunk buffer; skipping moves past bytes without reading them. */
class ChunkReader {
  private buf = Buffer.alloc(0);
  private start = 0;
  private pos = 0;

  constructor(private readonly fd: number) {}

  take(n: number): Buffer {
    if (this.pos + n > this.start + this.buf.length) this.fill(n);
    const at = this.pos - this.start;
    this.pos += n;
    return this.buf.subarray(at, at + n);
  }

  skip(n: number): void {
    this.pos += n;
  }

  u32 = () => this.take(4).readUInt32LE(0);
  u64 = () => safeNumber(this.take(8).readBigUInt64LE(0));

  private fill(n: number): void {
    const buf = Buffer.alloc(Math.max(n, CHUNK));
    const read = readSync(this.fd, buf, 0, buf.length, this.pos);
    if (read < n) throw new Error('GGUF header is truncated');
    this.buf = buf.subarray(0, read);
    this.start = this.pos;
  }
}

function safeNumber(n: bigint): number {
  if (n > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('GGUF length out of range');
  return Number(n);
}

/** A numeric value of `type` (integers, floats, bool) as a number; undefined for strings and arrays. */
function readNumber(r: ChunkReader, type: number): number | undefined {
  const size = FIXED_SIZE[type];
  if (size === undefined) return undefined;
  const b = r.take(size);
  switch (type) {
    case 0:
    case 7:
      return b.readUInt8(0);
    case 1:
      return b.readInt8(0);
    case 2:
      return b.readUInt16LE(0);
    case 3:
      return b.readInt16LE(0);
    case 4:
      return b.readUInt32LE(0);
    case 5:
      return b.readInt32LE(0);
    case 6:
      return b.readFloatLE(0);
    case 10:
      return Number(b.readBigUInt64LE(0));
    case 11:
      return Number(b.readBigInt64LE(0));
    default:
      return b.readDoubleLE(0);
  }
}

/** Move past a value of `type` without reading what doesn't need reading. */
function skipValue(r: ChunkReader, type: number): void {
  const size = FIXED_SIZE[type];
  if (size !== undefined) {
    r.skip(size);
  } else if (type === STRING) {
    r.skip(r.u64());
  } else if (type === ARRAY) {
    const elem = r.u32();
    const count = r.u64();
    const elemSize = FIXED_SIZE[elem];
    if (elemSize !== undefined) r.skip(count * elemSize);
    else for (let i = 0; i < count; i++) skipValue(r, elem);
  } else {
    throw new Error(`unknown GGUF value type ${type}`);
  }
}

/**
 * Scan the header's keys in order and return `read(r, type)` for the first key `wanted` accepts, reading no further;
 * undefined when no key matches. A missing, foreign, truncated or malformed file is undefined too: callers treat
 * "can't tell" as the plain case.
 */
function findKey<T>(
  path: string,
  wanted: (key: string) => boolean,
  read: (r: ChunkReader, type: number) => T,
): T | undefined {
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch {
    return undefined;
  }
  try {
    const r = new ChunkReader(fd);
    if (r.take(4).toString('latin1') !== 'GGUF') return undefined;
    const version = r.u32();
    if (version < 2) return undefined;
    r.u64(); // tensor count
    const kvs = r.u64();
    if (kvs > MAX_KVS) return undefined;
    for (let i = 0; i < kvs; i++) {
      const keyLength = r.u64();
      if (keyLength > MAX_KEY) return undefined;
      const key = r.take(keyLength).toString('utf8');
      const type = r.u32();
      if (wanted(key)) return read(r, type);
      skipValue(r, type);
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

/**
 * Whether the GGUF at `path` has MTP layers: a key ending in `.nextn_predict_layers` (`qwen35.nextn_predict_layers`)
 * with a value above 0. An unreadable or malformed file is false, so the model just runs without MTP.
 */
export function hasMtpLayers(path: string): boolean {
  const layers = findKey(
    path,
    (key) => key.endsWith('.nextn_predict_layers'),
    (r, type) => readNumber(r, type),
  );
  return (layers ?? 0) > 0;
}

/**
 * The GGUF's `general.architecture` (`qwen35`, `inkling2_loop`); undefined when the file is unreadable or malformed,
 * the key is missing or not a string, or the name is longer than any real one.
 */
export function ggufArchitecture(path: string): string | undefined {
  return findKey(
    path,
    (key) => key === 'general.architecture',
    (r, type) => {
      if (type !== STRING) return undefined;
      const length = r.u64();
      return length > MAX_ARCH ? undefined : r.take(length).toString('utf8');
    },
  );
}
