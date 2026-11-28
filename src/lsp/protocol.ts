import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * The Language Server Protocol on the wire: the message types quail reads, and the base protocol's framing (a
 * `Content-Length` header, a blank line, then that many bytes of JSON).
 */

/** A zero-based line and UTF-16 column. */
export interface Position {
  line: number;
  character: number;
}
/** A span between two positions, end exclusive. */
export interface Range {
  start: Position;
  end: Position;
}
/** A range in a file, as definition and references answer. */
export interface Location {
  uri: string;
  range: Range;
}
/** One problem a server reports in a file. Severity 1 is an error, 4 a hint. */
export interface Diagnostic {
  range: Range;
  severity?: number;
  message: string;
  source?: string;
  code?: string | number;
}

/** A JSON-RPC message from the server: a reply (id), a notification (method) or a request (both). */
export interface IncomingMessage {
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { message: string };
}

/** One JSON-RPC message, framed for a server's stdin. */
export function frame(msg: object): Buffer {
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...msg }), 'utf8');
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii'), body]);
}

/**
 * The complete message bodies at the front of `buf`, and the bytes left over for the next read. A header block
 * without a Content-Length is skipped, so one malformed header can't wedge the stream.
 */
export function takeFrames(buf: Buffer): { bodies: string[]; rest: Buffer } {
  const bodies: string[] = [];
  for (;;) {
    const headerEnd = buf.indexOf('\r\n\r\n');
    if (headerEnd < 0) return { bodies, rest: buf };
    const m = /Content-Length:\s*(\d+)/i.exec(buf.subarray(0, headerEnd).toString('ascii'));
    if (!m) {
      buf = buf.subarray(headerEnd + 4);
      continue;
    }
    const len = Number(m[1]);
    if (buf.length < headerEnd + 4 + len) return { bodies, rest: buf };
    bodies.push(buf.subarray(headerEnd + 4, headerEnd + 4 + len).toString('utf8'));
    buf = buf.subarray(headerEnd + 4 + len);
  }
}

/** A file URI in Node's spelling, so a server's URI for a file (its own percent-encoding) matches quail's. */
export const normUri = (u: string) => {
  try {
    return pathToFileURL(fileURLToPath(u)).href;
  } catch {
    return u;
  }
};
