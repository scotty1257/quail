/**
 * The RIFF and data sizes in the header of a clip sent while it is recorded: 0xFFFFFFFF, "unknown", as streaming
 * writers mark it. The engine takes the length from the bytes it got (see voiceMethodSchemas in
 * src/desktop/protocol/intents.ts).
 */
export const STREAMED_SIZE = 0xffff_ffff;

/**
 * A 44-byte header for mono 16-bit PCM at `rate`. With `dataBytes` it is a whole file's; without, a streamed clip's,
 * whose sizes say unknown (STREAMED_SIZE).
 */
export function wavHeader(rate: number, dataBytes?: number): Uint8Array {
  const header = new Uint8Array(44);
  const view = new DataView(header.buffer);
  const ascii = (at: number, text: string) => {
    for (let i = 0; i < text.length; i++) header[at + i] = text.charCodeAt(i);
  };
  ascii(0, 'RIFF');
  view.setUint32(4, dataBytes === undefined ? STREAMED_SIZE : 36 + dataBytes, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, 'data');
  view.setUint32(40, dataBytes ?? STREAMED_SIZE, true);
  return header;
}

/** A whole mono 16-bit WAV file of `samples` at `rate`. */
export function encodeWav(samples: Int16Array, rate: number): Uint8Array {
  const pcm = pcmBytes(samples);
  const wav = new Uint8Array(44 + pcm.length);
  wav.set(wavHeader(rate, pcm.length));
  wav.set(pcm, 44);
  return wav;
}

/** The samples as little-endian bytes, whatever the machine's own order. */
export function pcmBytes(samples: Int16Array): Uint8Array {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i++) view.setInt16(i * 2, samples[i], true);
  return bytes;
}

/** Float samples (-1 to 1) as 16-bit ones; anything past full scale is clipped. */
export function floatToInt16(samples: Float32Array): Int16Array {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    out[i] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
  }
  return out;
}

/**
 * A simple PCM WAV's format and samples, for the tests' fake engine: the chunks are walked, so a header with more
 * than `fmt ` and `data` still reads. A data size of STREAMED_SIZE means "to the end".
 */
export function readWav(bytes: Uint8Array): { rate: number; channels: number; bits: number; samples: Int16Array } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('Not a WAV file.');
  let at = 12;
  let format = { rate: 0, channels: 0, bits: 0 };
  while (at + 8 <= bytes.length) {
    const size = view.getUint32(at + 4, true);
    if (tag(at) === 'fmt ') {
      format = {
        channels: view.getUint16(at + 10, true),
        rate: view.getUint32(at + 12, true),
        bits: view.getUint16(at + 22, true),
      };
    } else if (tag(at) === 'data') {
      const end = size === STREAMED_SIZE ? bytes.length : Math.min(bytes.length, at + 8 + size);
      const count = Math.floor((end - at - 8) / 2);
      const samples = new Int16Array(count);
      for (let i = 0; i < count; i++) samples[i] = view.getInt16(at + 8 + i * 2, true);
      return { ...format, samples };
    }
    at += 8 + size + (size % 2);
  }
  throw new Error('The WAV file has no data.');
}

/** Bytes as base64, in slices so a long clip does not overflow the argument list. */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export function base64ToBytes(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
