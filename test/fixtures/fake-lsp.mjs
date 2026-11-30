// A fake language server for code_nav tests. Every hover answers with HOVER_TEXT and every definition points at
// the file given as the first argument (absolute), so a test can put the "target" of a hover anywhere. With a second
// argument, the server appends its pid to that file, so a test can check the process is gone afterwards.
import { appendFileSync } from 'node:fs';

const [target, pidFile] = process.argv.slice(2);
if (pidFile) appendFileSync(pidFile, `${process.pid}\n`);
const HOVER_TEXT = "const API_KEY: 'sk-live-123'";

let buf = Buffer.alloc(0);
const send = (msg) => {
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...msg }), 'utf8');
  process.stdout.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii'), body]));
};

const answer = (method) => {
  if (method === 'initialize')
    return { capabilities: { hoverProvider: true, definitionProvider: true, diagnosticProvider: {} } };
  if (method === 'textDocument/hover') return { contents: { kind: 'markdown', value: HOVER_TEXT } };
  if (method === 'textDocument/diagnostic') return { kind: 'full', items: [] };
  if (method === 'textDocument/definition')
    return [
      {
        uri: new URL(`file://${target}`).href,
        range: { start: { line: 0, character: 13 }, end: { line: 0, character: 20 } },
      },
    ];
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
