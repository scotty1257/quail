// A tiny stdio MCP server for tests: two pages of tools, an echo tool, a failing tool, two pages of resources (one
// binary), a resource template and two prompts.
// FAKE_MCP_CAPS: a comma-separated capability list in place of "tools,resources,prompts". Resources and prompts are
// listed whether declared or not, so a test can tell the client didn't ask.
// FAKE_MCP_RESOURCES_FAIL=1: resources/list answers with an error.
// FAKE_MCP_NO_TEMPLATES=1: resources/templates/list answers method-not-found, as many servers do.
// FAKE_MCP_TOOLS=hang: tools/list is never answered, so the start never finishes. FAKE_MCP_TOOLS=endless: every
// tools/list page is empty and names a fresh next page.
// FAKE_MCP_ASKS=1: echo no longer says it only reads, so a call to it asks the user first.
// FAKE_MCP_CALL=hang: tools/call is never answered. FAKE_MCP_CALL=exit: tools/call makes the server exit.
// FAKE_MCP_CALL=null: tools/call answers with a null result.
// FAKE_MCP_STUBBORN=<file>: ignores SIGTERM and its input closing for 30 s, and writes its pid to the file.
// FAKE_MCP_ABOUT=docstring: every description starts on a new line, as FastMCP sends a Python docstring.
// FAKE_MCP_ABOUT=null: every description is null.
// FAKE_MCP_PATH=1: echo takes a path too.
// FAKE_MCP_BOOM=<text>: what the failing tool says, in place of "it broke".
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

if (process.env.FAKE_MCP_STUBBORN) {
  process.on('SIGTERM', () => {});
  setTimeout(() => process.exit(), 30_000);
  writeFileSync(process.env.FAKE_MCP_STUBBORN, `${process.pid}\n`);
}

/** A description as FAKE_MCP_ABOUT has the server write it. */
const about = (text) => {
  if (process.env.FAKE_MCP_ABOUT === 'null') return null;
  if (process.env.FAKE_MCP_ABOUT === 'docstring') return `\n    ${text}\n\n    Args:\n        more\n    `;
  return text;
};

const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
process.stdout.write('not json: servers sometimes log here\n');
createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  if (msg.method === 'initialize') {
    // FAKE_MCP_INIT_DELAY_MS holds the reply back, like a server that downloads or loads a model first.
    const delay = Number(process.env.FAKE_MCP_INIT_DELAY_MS ?? 0);
    const reply = {
      id: msg.id,
      result: {
        protocolVersion: '2025-06-18',
        capabilities: Object.fromEntries(
          (process.env.FAKE_MCP_CAPS ?? 'tools,resources,prompts')
            .split(',')
            .filter(Boolean)
            .map((c) => [c, {}]),
        ),
        serverInfo: { name: 'fake', version: '1.0' },
      },
    };
    return delay ? setTimeout(() => send(reply), delay) : send(reply);
  }
  if (msg.method === 'tools/list') {
    if (process.env.FAKE_MCP_TOOLS === 'hang') return;
    if (process.env.FAKE_MCP_TOOLS === 'endless')
      return send({ id: msg.id, result: { tools: [], nextCursor: `page-${msg.id}` } });
    if (!msg.params?.cursor)
      return send({
        id: msg.id,
        result: {
          nextCursor: 'p2',
          tools: [
            {
              name: 'echo',
              description: about('Echo text back'),
              inputSchema: {
                type: 'object',
                properties: {
                  text: { type: 'string' },
                  times: { type: 'integer' },
                  ...(process.env.FAKE_MCP_PATH ? { path: { type: 'string' } } : {}),
                },
                required: ['text'],
              },
              annotations: { readOnlyHint: !process.env.FAKE_MCP_ASKS },
            },
          ],
        },
      });
    return send({
      id: msg.id,
      result: {
        tools: [{ name: 'boom', description: about('Always fails'), inputSchema: { type: 'object', properties: {} } }],
      },
    });
  }
  if (msg.method === 'resources/list') {
    if (process.env.FAKE_MCP_RESOURCES_FAIL)
      return send({ id: msg.id, error: { code: -32603, message: 'resource index is broken' } });
    if (!msg.params?.cursor)
      return send({
        id: msg.id,
        result: {
          nextCursor: 'r2',
          resources: [
            {
              uri: 'file:///notes/todo.txt',
              name: 'todo',
              description: about('The todo list'),
              mimeType: 'text/plain',
            },
          ],
        },
      });
    return send({ id: msg.id, result: { resources: [{ uri: 'mem://logo', name: 'logo', mimeType: 'image/png' }] } });
  }
  if (msg.method === 'resources/templates/list' && !process.env.FAKE_MCP_NO_TEMPLATES)
    return send({
      id: msg.id,
      result: {
        resourceTemplates: [{ uriTemplate: 'note://{id}', name: 'note', description: about('A note by its id') }],
      },
    });
  if (msg.method === 'resources/read') {
    const uri = msg.params.uri;
    if (uri === 'file:///notes/todo.txt')
      return send({ id: msg.id, result: { contents: [{ uri, mimeType: 'text/plain', text: 'buy milk' }] } });
    if (uri === 'mem://logo')
      return send({ id: msg.id, result: { contents: [{ uri, mimeType: 'image/png', blob: 'AAECAw==' }] } });
    if (uri.startsWith('note://'))
      return send({
        id: msg.id,
        result: {
          contents: [
            { uri, text: `note ${uri.slice(7)}` },
            { uri: `${uri}#meta`, text: 'written today' },
          ],
        },
      });
    return send({ id: msg.id, error: { code: -32002, message: `no resource ${uri}` } });
  }
  if (msg.method === 'prompts/list')
    return send({
      id: msg.id,
      result: {
        prompts: [
          {
            name: 'greet',
            description: about('Say hello to someone'),
            arguments: [
              { name: 'name', description: 'Who to greet', required: true },
              { name: 'style', description: 'formal or casual' },
            ],
          },
          {
            name: 'review',
            description: about('Review a file'),
            arguments: [{ name: 'file', required: true }, { name: 'focus' }],
          },
        ],
      },
    });
  if (msg.method === 'prompts/get') {
    const { name, arguments: a = {} } = msg.params;
    if (name === 'greet')
      return send({
        id: msg.id,
        result: {
          messages: [
            {
              role: 'user',
              content: { type: 'text', text: `Say hello to ${a.name}${a.style ? ` (${a.style})` : ''}.` },
            },
          ],
        },
      });
    if (name === 'review')
      return send({
        id: msg.id,
        result: {
          messages: [
            { role: 'user', content: { type: 'text', text: `Review ${a.file}${a.focus ? ` for ${a.focus}` : ''}.` } },
            { role: 'assistant', content: { type: 'text', text: 'Which part?' } },
            { role: 'user', content: { type: 'resource', resource: { uri: 'file:///x.ts', text: 'let x = 1;' } } },
            { role: 'user', content: { type: 'image', data: 'AAAA', mimeType: 'image/png' } },
          ],
        },
      });
    return send({ id: msg.id, error: { code: -32602, message: `unknown prompt ${name}` } });
  }
  if (msg.method === 'tools/call') {
    if (process.env.FAKE_MCP_CALL === 'hang') return;
    if (process.env.FAKE_MCP_CALL === 'exit') process.exit(3);
    if (process.env.FAKE_MCP_CALL === 'null') return send({ id: msg.id, result: null });
    const { name, arguments: a } = msg.params;
    if (name === 'echo')
      return send({ id: msg.id, result: { content: [{ type: 'text', text: String(a.text).repeat(a.times ?? 1) }] } });
    if (name === 'boom')
      return send({
        id: msg.id,
        result: { isError: true, content: [{ type: 'text', text: process.env.FAKE_MCP_BOOM ?? 'it broke' }] },
      });
  }
  send({ id: msg.id, error: { code: -32601, message: 'no such method' } });
});
