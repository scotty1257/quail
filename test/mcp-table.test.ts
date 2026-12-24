import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { McpClient } from '../src/mcp/client';
import { mcpToolDefs } from '../src/mcp/tools';
import type { ToolResult } from '../src/tools/registry';

let server: Server;
let client: McpClient;

/** A client of a fake server whose one tool, `list_issues`, answers every call with `result`. */
async function replying(result: unknown) {
  server = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const msg = JSON.parse(body);
    if (msg.id === undefined) return res.writeHead(202).end();
    const reply =
      msg.method === 'initialize'
        ? { serverInfo: { name: 'x' } }
        : msg.method === 'tools/list'
          ? { tools: [{ name: 'list_issues' }] }
          : result;
    res
      .writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: reply }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  client = new McpClient('x', { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp` });
  await client.start(5000);
  return client;
}

/** The reply as the model's tool call gets it. */
async function call(result: unknown): Promise<ToolResult> {
  const [tool] = mcpToolDefs(await replying(result));
  return (await tool.run({}, { cwd: '.', signal: new AbortController().signal } as never)) as ToolResult;
}

const text = (t: string) => ({ type: 'text', text: t });
const ROWS = [
  { id: 1, name: 'a' },
  { id: 2, name: 'b' },
];
const TABLE = {
  kind: 'table',
  title: 'list_issues',
  columns: [{ label: 'id', numeric: true }, { label: 'name' }],
  rows: [
    [1, 'a'],
    [2, 'b'],
  ],
};

afterEach(() => {
  client.stop();
  server.closeAllConnections();
  server.close();
});

describe('MCP tools that return rows carry a table card', () => {
  it('reads structured content, titled by the tool, and leaves the text alone', async () => {
    const r = await call({ content: [text('two issues')], structuredContent: { items: ROWS } });
    expect(r.card).toEqual(TABLE);
    expect(r.output).toBe('two issues');
    expect(r.summary).toBe('1 line');
  });

  it('reads text that is JSON rows as a whole', async () => {
    const json = JSON.stringify(ROWS, null, 2);
    const r = await call({ content: [text(json)] });
    expect(r.card).toEqual(TABLE);
    expect(r.output).toBe(json);
    expect(r.summary).toBe('10 lines');
  });

  it('keeps the structured JSON as the text when the reply has none', async () => {
    const r = await call({ structuredContent: { items: ROWS } });
    expect(r.card).toEqual(TABLE);
    expect(r.output).toBe(JSON.stringify({ items: ROWS }, null, 2));
  });

  it.each([
    ['is not rows', { total: 2 }],
    ['is null', null],
  ])('tries the text when the structured content %s', async (_, structuredContent) => {
    const r = await call({ content: [text(JSON.stringify(ROWS))], structuredContent });
    expect(r.card).toEqual(TABLE);
  });

  it('cleans escape sequences out of a cell and a heading', async () => {
    const rows = [{ 'n\u001b[31m': '\u001b[2Jred\u202e\nline' }, { 'n\u001b[31m': 'ok' }];
    const r = await call({ content: [text(JSON.stringify(rows))] });
    expect(JSON.stringify(r.card)).not.toMatch(/\\u001b|\\n|\u202e/);
    expect(r.card).toMatchObject({ kind: 'table', rows: [['[2Jred line'], ['ok']] });
  });

  it('trims 10,000 rows and counts the rest', async () => {
    const rows = Array.from({ length: 10_000 }, (_, id) => ({ id }));
    const r = await call({ content: [], structuredContent: { rows } });
    expect(r.card).toMatchObject({ kind: 'table', more: 9800 });
  });

  it.each([
    ['prose', { content: [text('There are two issues: a and b.')] }],
    ['JSON followed by prose', { content: [text(`${JSON.stringify(ROWS)}\nThat is all.`)] }],
    ['one object', { content: [text('{"id":1}')] }],
    ['an error', { isError: true, content: [text(JSON.stringify(ROWS))] }],
    ['a structured error', { isError: true, content: [text('no')], structuredContent: { items: ROWS } }],
    ['JSON past the size limit', { content: [text(`[{"a":1},${' '.repeat(2_000_000)}{"a":2}]`)] }],
  ])('has no card for %s', async (_, result) => {
    expect((await call(result)).card).toBeUndefined();
  });
});
