import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A fake Ollama server: each /api/chat request pops the next scripted reply and streams it as NDJSON.
 * It simulates a KV prefix cache (the longest common prefix with the previous prompt is "cached"),
 * so tests can check cache metrics end to end.
 */
export type Reply = {
  content?: string;
  thinking?: string;
  tool_calls?: { function: { name: string; arguments: Record<string, unknown> } }[];
  delayMs?: number;
  /** FakeOpenAI: stream each tool call's arguments in 8 pieces, this far apart (a long call being generated). */
  toolDelayMs?: number;
  /** Stream nothing until the client gives up (watchdog tests). */
  hang?: boolean;
  doneReason?: string;
  /** Stream the content, then close the response without the final chunk (a server that died mid-reply). */
  truncate?: boolean;
  /**
   * FakeOpenAI: how the stream ends: [DONE] alone and without its trailing newline, finish_reason without [DONE],
   * or [DONE] alone.
   */
  sseEnd?: 'done-no-newline' | 'no-done' | 'no-finish';
  /** load_duration to report, in ms (default 1): over 500 ms quail counts the request as a model reload. */
  loadMs?: number;
  /** Respond with this HTTP error instead. */
  error?: { status: number; message: string };
  /** Stream the content, then this error in the stream (a 200 response the server gave up on, as Ollama does). */
  streamError?: string;
};

export interface FakeRequest {
  model: string;
  messages: {
    role: string;
    content: string;
    thinking?: string;
    tool_calls?: unknown[];
    tool_name?: string;
    images?: unknown[];
  }[];
  tools?: { function: { name: string } }[];
  think?: boolean | string;
  options?: Record<string, unknown>;
  format?: unknown;
  keep_alive?: string;
}

/** A stand-in for the chat template: what the server would tokenize. */
export const renderFake = (r: Pick<FakeRequest, 'messages' | 'tools'>) =>
  JSON.stringify(r.tools ?? []) +
  r.messages
    .map(
      (m) =>
        `<${m.role}>${m.thinking ? `<think>${m.thinking}</think>` : ''}${m.content}${m.tool_calls ? JSON.stringify(m.tool_calls) : ''}`,
    )
    .join('');

export class FakeOllama {
  script: Reply[] = [];
  requests: FakeRequest[] = [];
  /** Report prompt_eval_cached_count (newer Ollama) or leave it out (older builds). */
  reportCached = true;
  host = '';
  /** Answer some requests without consuming the script (e.g. compaction requests). */
  responder?: (req: FakeRequest) => Reply | undefined;
  /** Set by tests to observe aborted streams. */
  aborted = 0;
  /** Render the think flag at the top of the prompt, as templates with a reasoning line in the system prompt do. */
  thinkInTemplate = false;
  /** What /api/ps reports as loaded, or 'error' to answer it with a 500. */
  ps: string[] | 'error' = [];
  /** /api/ps requests served. */
  psCalls = 0;
  /** What /api/show reports each model can do. */
  capabilities = ['completion', 'tools', 'thinking'];
  private server?: Server;
  /** The previous prompt per model: each loaded model has its own KV cache, so a model switched to starts cold. */
  private lastPrompt = new Map<string, string>();

  async start() {
    this.server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', async () => {
        const j = body ? JSON.parse(body) : {};
        if (req.url === '/api/tags')
          return res.end(
            JSON.stringify({
              models: [
                { name: 'small', size: 1, modified_at: new Date().toISOString(), details: {} },
                { name: 'big', size: 2, modified_at: new Date().toISOString(), details: {} },
              ],
            }),
          );
        if (req.url === '/api/generate') return res.end(JSON.stringify({ done: true, response: '' }));
        if (req.url === '/api/embed') return res.writeHead(404).end('{"error":"model not found"}');
        if (req.url === '/api/show')
          return res.end(
            JSON.stringify({
              template: `template for ${j.model}`,
              capabilities: this.capabilities,
              parameters: 'num_ctx 8192',
              details: {},
            }),
          );
        if (req.url === '/api/ps') {
          this.psCalls++;
          if (this.ps === 'error') return res.writeHead(500).end('{"error":"boom"}');
          return res.end(
            JSON.stringify({ models: this.ps.map((name) => ({ name, model: name, size: 1, size_vram: 1 })) }),
          );
        }
        if (req.url !== '/api/chat') return res.writeHead(404).end();
        this.requests.push(j);
        const r = this.responder?.(j) ?? this.script.shift() ?? { content: 'done' };
        if (r.error)
          return res
            .writeHead(r.error.status, { 'Content-Type': 'application/json' })
            .end(JSON.stringify({ error: r.error.message }));
        res.on('close', () => {
          if (!res.writableEnded) this.aborted++;
        });
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        if (r.hang) return; // never answers; the client must cancel
        const prompt = (this.thinkInTemplate ? `<think=${j.think}>` : '') + renderFake(j);
        const last = this.lastPrompt.get(j.model) ?? '';
        let common = 0;
        while (common < prompt.length && common < last.length && prompt[common] === last[common]) common++;
        this.lastPrompt.set(j.model, prompt);
        const send = async (field: 'thinking' | 'content', text: string) => {
          for (const w of text.split(/(?<= )/)) {
            if (!w) continue;
            if (r.delayMs) await new Promise((ok) => setTimeout(ok, r.delayMs));
            if (res.destroyed) return false;
            res.write(
              JSON.stringify({
                model: j.model,
                message: {
                  role: 'assistant',
                  content: field === 'content' ? w : '',
                  ...(field === 'thinking' ? { thinking: w } : {}),
                },
                done: false,
              }) + '\n',
            );
          }
          return true;
        };
        if (r.thinking && !(await send('thinking', r.thinking))) return;
        if (!(await send('content', r.content ?? ''))) return;
        if (r.truncate) return res.end();
        if (r.streamError) return res.end(`${JSON.stringify({ error: r.streamError })}\n`);
        const promptTokens = Math.ceil(prompt.length / 4);
        const cached = Math.floor(common / 4);
        res.end(
          JSON.stringify({
            model: j.model,
            message: { role: 'assistant', content: '', tool_calls: r.tool_calls },
            done: true,
            done_reason: r.doneReason ?? 'stop',
            prompt_eval_count: promptTokens,
            ...(this.reportCached ? { prompt_eval_cached_count: cached } : {}),
            prompt_eval_duration: Math.max(1, promptTokens - cached) * 1e6, // 1 ms per evaluated token
            eval_count: 10,
            eval_duration: 1e8,
            load_duration: (r.loadMs ?? 1) * 1e6,
          }) + '\n',
        );
      });
    });
    await new Promise<void>((ok) => this.server!.listen(0, '127.0.0.1', ok));
    this.host = `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}`;
    return this;
  }

  /** Forget every cached prompt, as a server does when it evicts its slots. */
  evict() {
    this.lastPrompt.clear();
  }

  reset() {
    this.script = [];
    this.requests = [];
    this.lastPrompt.clear();
    this.aborted = 0;
    this.responder = undefined;
    this.thinkInTemplate = false;
    this.ps = [];
    this.psCalls = 0;
    this.capabilities = ['completion', 'tools', 'thinking'];
  }

  close() {
    this.server?.closeAllConnections?.();
    this.server?.close();
  }
}
