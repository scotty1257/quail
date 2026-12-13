/** One key/value of a test GGUF: a u32, a string, or an array of strings (the tokenizer's shape). */
export type GgufValue = { u32: number } | { str: string } | { strings: string[] } | { u8s: number };

const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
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
