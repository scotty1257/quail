// A fake language server that publishes diagnostics as a real one does: on open, and after each change. Text with
// BAD in it gets an error whose message names the version, so a test can tell which version it is shown.
//
// Modes (the second argument):
//   normal  publishes for every version at once
//   slow    publishes for a clean version 9 s late, so it misses any deadline a test sets
//   quiet   publishes nothing for a clean version (the server only speaks up about errors)
//   mute    never publishes at all, so a test can see the "not checked" case

const mode = process.argv[2] ?? 'normal';
let buf = Buffer.alloc(0);

const send = (msg) => {
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...msg }), 'utf8');
  process.stdout.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii'), body]));
};

const publish = (uri, version, text) => {
  const diagnostics = text.includes('BAD')
    ? [
        {
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
          severity: 1,
          code: 2304,
          source: 'ts',
          message: `error in v${version}`,
        },
      ]
    : [];
  send({ method: 'textDocument/publishDiagnostics', params: { uri, version, diagnostics } });
};

const onChange = (uri, version, text) => {
  if (mode === 'quiet' && !text.includes('BAD')) return;
  if (mode === 'slow' && !text.includes('BAD')) return setTimeout(() => publish(uri, version, text), 9000);
  publish(uri, version, text);
};

const handle = (msg) => {
  if (msg.method === 'initialize') return send({ id: msg.id, result: { capabilities: {} } });
  if (msg.method === 'textDocument/didOpen') {
    const { uri, version, text } = msg.params.textDocument;
    if (mode !== 'mute') publish(uri, version, text);
    return;
  }
  if (msg.method === 'textDocument/didChange') {
    if (mode === 'mute') return;
    const { uri, version } = msg.params.textDocument;
    return onChange(uri, version, msg.params.contentChanges[0].text);
  }
  if (msg.method === 'shutdown') return send({ id: msg.id, result: null });
  if (msg.method === 'exit') process.exit(0);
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
    handle(msg);
  }
});
