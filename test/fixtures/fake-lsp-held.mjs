// A fake language server a test holds open: it notes each start in <dir>/starts, and answers `initialize` only once
// <dir>/go exists. From then on every file it is shown is clean, except that nothing is said while <dir>/mute exists.
// It gives up starting, with exit code 3, once <dir>/fail exists.
import { appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const [dir] = process.argv.slice(2);
appendFileSync(join(dir, 'starts'), 'started\n');

let buf = Buffer.alloc(0);
const send = (msg) => {
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...msg }), 'utf8');
  process.stdout.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii'), body]));
};

const handle = (msg) => {
  if (msg.method === 'exit') process.exit(0);
  if (msg.method === 'initialize') {
    const held = setInterval(() => {
      if (existsSync(join(dir, 'fail'))) process.exit(3);
      if (!existsSync(join(dir, 'go'))) return;
      clearInterval(held);
      send({ id: msg.id, result: { capabilities: {} } });
    }, 10);
    return;
  }
  if (existsSync(join(dir, 'mute'))) return;
  if (msg.method === 'textDocument/didOpen') {
    const { uri, version } = msg.params.textDocument;
    send({ method: 'textDocument/publishDiagnostics', params: { uri, version, diagnostics: [] } });
  }
  if (msg.id !== undefined) send({ id: msg.id, result: null });
};

process.stdin.on('data', (d) => {
  buf = Buffer.concat([buf, d]);
  for (;;) {
    const end = buf.indexOf('\r\n\r\n');
    if (end < 0) return;
    const len = Number(/Content-Length:\s*(\d+)/i.exec(buf.subarray(0, end).toString('ascii'))?.[1] ?? 0);
    if (buf.length < end + 4 + len) return;
    handle(JSON.parse(buf.subarray(end + 4, end + 4 + len).toString('utf8')));
    buf = buf.subarray(end + 4 + len);
  }
});
