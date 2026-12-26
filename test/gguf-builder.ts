/** One key/value of a test GGUF: a number, a string, or an array of strings (the tokenizer's shape). */
export type GgufValue =
  | { u32: number }
  | { i32: number }
  | { f32: number }
  | { str: string }
  | { strings: string[] }
  | { u8s: number };

const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
};
const i32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeInt32LE(n);
  return b;
};
const f32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeFloatLE(n);
  return b;
};
const u64 = (n: number) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
};
const str = (s: string) => Buffer.concat([u64(Buffer.byteLength(s)), Buffer.from(s)]);

function value(v: GgufValue): Buffer {
  if ('u32' in v) return Buffer.concat([u32(4), u32(v.u32)]);
  if ('i32' in v) return Buffer.concat([u32(5), i32(v.i32)]);
  if ('f32' in v) return Buffer.concat([u32(6), f32(v.f32)]);
  if ('str' in v) return Buffer.concat([u32(8), str(v.str)]);
  if ('u8s' in v) return Buffer.concat([u32(9), u32(0), u64(v.u8s), Buffer.alloc(v.u8s)]);
  return Buffer.concat([u32(9), u32(8), u64(v.strings.length), ...v.strings.map(str)]);
}

/** A GGUF v3 header with these key/values and no tensors: all hasMtpLayers reads. */
export function gguf(kvs: [string, GgufValue][]): Buffer {
  return Buffer.concat([
    Buffer.from('GGUF'),
    u32(3),
    u64(0),
    u64(kvs.length),
    ...kvs.map(([k, v]) => Buffer.concat([str(k), value(v)])),
  ]);
}
