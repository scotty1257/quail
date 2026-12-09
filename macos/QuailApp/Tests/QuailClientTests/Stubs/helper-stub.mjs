// A stand-in for the desktop helper, for the Swift client tests. It speaks the stdio protocol and behaves as the mode in
// its first argument says. Stdout carries frames only, as the real helper's does; anything else goes to stderr.
//
//   ready      answers hello with ready, answers the first request, then sends an event and a log
//   silent     never answers hello; writes its pid to the file named by the second argument
//   reject     answers hello with an incompatible reject and exits 1
//   crash      answers hello with ready, then exits 3 on the first request without replying
//   error      answers every request with a busy error reply
//   duplicate  sends the first reply twice, then answers later requests once
//   flood      writes 1 MiB to stderr before ready
//   split      sends ready in two chunks, cut inside a multi-byte character, with a pause between them
//
// Every mode exits when its stdin closes.
import { writeFileSync } from 'node:fs';
import readline from 'node:readline';

const mode = process.argv[2];
const engineVersion = mode === 'split' ? 'é🐦' : '1.0.0';

function send(frame, then) {
  process.stdout.write(`${JSON.stringify(frame)}\n`, then);
}

function readyFrame() {
  return {
    kind: 'ready',
    protocol: { major: 1, minor: 0 },
    engine: { version: engineVersion },
    capabilities: ['session', 'turn', 'decision', 'commands'],
    limits: { maxFrameBytes: 1048576 },
  };
}

function replyOk(requestId) {
  return { kind: 'reply', requestId, ok: true, result: { commands: [] } };
}

function sendSplitReady() {
  const bytes = Buffer.from(`${JSON.stringify(readyFrame())}\n`);
  // The four-byte bird emoji is cut after its second byte, so the first chunk ends mid-character.
  const cut = bytes.indexOf(Buffer.from('🐦')) + 2;
  process.stdout.write(bytes.subarray(0, cut));
  setTimeout(() => process.stdout.write(bytes.subarray(cut)), 100);
}

let replies = 0;

function onHello() {
  if (mode === 'silent') {
    writeFileSync(process.argv[3], String(process.pid));
    return;
  }
  if (mode === 'reject') {
    send({ kind: 'reject', error: { code: 'incompatible', message: 'old' } }, () => process.exit(1));
    return;
  }
  if (mode === 'split') {
    sendSplitReady();
    return;
  }
  send(readyFrame());
}

function onRequest(frame) {
  if (mode === 'crash') process.exit(3);
  if (mode === 'error') {
    send({ kind: 'reply', requestId: frame.requestId, ok: false, error: { code: 'busy', message: 'The engine is busy.' } });
    return;
  }
  if (mode === 'duplicate') {
    replies += 1;
    send(replyOk(frame.requestId));
    if (replies === 1) send(replyOk(frame.requestId));
    return;
  }
  send(replyOk(frame.requestId));
  send({
    kind: 'event',
    sessionId: 's1',
    seq: 1,
    turnId: 't1',
    controller: { kind: 'turn.started', turnId: 't1', input: 'hi' },
  });
  send({ kind: 'log', level: 'info', text: 'engine ready' });
}

if (mode === 'flood') process.stderr.write(Buffer.alloc(1024 * 1024, 'x'));

const lines = readline.createInterface({ input: process.stdin });
lines.on('line', (line) => {
  const frame = JSON.parse(line);
  if (frame.kind === 'hello') onHello();
  if (frame.kind === 'request') onRequest(frame);
});
lines.on('close', () => process.exit(0));
