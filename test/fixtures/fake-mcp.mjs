// A tiny stdio MCP server for tests: two pages of tools, an echo tool, a failing tool.
import { createInterface } from 'node:readline';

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
        capabilities: { tools: {} },
        serverInfo: { name: 'fake', version: '1.0' },
      },
    };
    return delay ? setTimeout(() => send(reply), delay) : send(reply);
  }
  if (msg.method === 'tools/list') {
    if (!msg.params?.cursor)
      return send({
        id: msg.id,
        result: {
          nextCursor: 'p2',
          tools: [
            {
              name: 'echo',
              description: 'Echo text back',
              inputSchema: {
                type: 'object',
                properties: { text: { type: 'string' }, times: { type: 'integer' } },
                required: ['text'],
              },
              annotations: { readOnlyHint: true },
            },
          ],
        },
      });
    return send({
      id: msg.id,
      result: {
        tools: [{ name: 'boom', description: 'Always fails', inputSchema: { type: 'object', properties: {} } }],
      },
    });
  }
  if (msg.method === 'tools/call') {
    const { name, arguments: a } = msg.params;
    if (name === 'echo')
      return send({ id: msg.id, result: { content: [{ type: 'text', text: String(a.text).repeat(a.times ?? 1) }] } });
    if (name === 'boom')
      return send({ id: msg.id, result: { isError: true, content: [{ type: 'text', text: 'it broke' }] } });
  }
  send({ id: msg.id, error: { code: -32601, message: 'no such method' } });
});
