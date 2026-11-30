// A fake language server for edit-feedback tests: every textDocument/diagnostic answers with the diagnostics in the
// JSON file given as the first argument, so a test decides what "the compiler" reports.
import { readFileSync } from 'node:fs';

const [diagsFile] = process.argv.slice(2);

let buf = Buffer.alloc(0);
const send = (msg) => {
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...msg }), 'utf8');
  process.stdout.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii'), body]));
};

const answer = (method) => {
  if (method === 'initialize') return { capabilities: { diagnosticProvider: {} } };
  if (method === 'textDocument/diagnostic') return { kind: 'full', items: JSON.parse(readFileSync(diagsFile, 'utf8')) };
  return null;
};

process.stdin.on('data', (d) => {
  buf = Buffer.concat([buf, d]);
  for (;;) {
    const end = buf.indexOf('\r\n\r\n');
    if (end < 0) return;
    const len = Number(/Content-Length:\s*(\d+)/i.exec(buf.subarray(0, end).toString('ascii'))?.[1] ?? 0);
    if (buf.length < end + 4 + len) return;
    const msg = JSON.parse(buf.subarray(end + 4, end + 4 + len).toString('utf8'));
    buf = buf.subarray(end + 4 + len);
    if (msg.method === 'exit') process.exit(0);
    if (msg.id !== undefined) send({ id: msg.id, result: answer(msg.method) });
  }
});
