import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Session } from './agent/session';
import type { Config, Mode } from './config';
import { createSession } from './modes';

/**
 * `quail serve`: a small local HTTP API over the agent loop.
 *
 *   POST /sessions                 { mode?, cwd?, model?, auto? }  → { id }
 *   POST /sessions/:id/messages    { input }                       → Server-Sent Events, one AgentEvent per event
 *   GET  /sessions/:id                                             → { id, mode, model, messages }
 *   DELETE /sessions/:id
 *
 * Binds to 127.0.0.1 only. Tool calls that would need a human approval are declined (there is nobody to ask),
 * unless the session was created with auto: true — then the usual permission rules and the sandbox apply.
 */
export function startServer(config: Config, port = 4317, host = '127.0.0.1'): Promise<Server> {
  const sessions = new Map<string, Session>();
  const running = new Map<string, AbortController>();

  const json = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const readBody = (req: IncomingMessage) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      let data = '';
      req.on('data', (c) => {
        data += c;
        if (data.length > 5_000_000) reject(new Error('body too large'));
      });
      req.on('end', () => {
        try {
          resolve(data ? (JSON.parse(data) as Record<string, unknown>) : {});
        } catch {
          reject(new Error('invalid JSON'));
        }
      });
      req.on('error', reject);
    });

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const parts = url.pathname.split('/').filter(Boolean);
    try {
      if (req.method === 'POST' && parts.length === 1 && parts[0] === 'sessions') {
        const b = await readBody(req);
        const mode = (['ask', 'chat', 'code'].includes(String(b.mode)) ? b.mode : 'code') as Mode;
        const s = createSession({
          config,
          mode,
          cwd: typeof b.cwd === 'string' ? b.cwd : process.cwd(),
          model: typeof b.model === 'string' ? b.model : undefined,
        });
        s.auto = b.auto === true;
        sessions.set(s.id, s);
        return json(res, 201, { id: s.id, mode: s.mode, model: s.model });
      }
      const s = parts[0] === 'sessions' && parts[1] ? sessions.get(parts[1]) : undefined;
      if (parts[0] === 'sessions' && parts[1] && !s) return json(res, 404, { error: 'no such session' });
      if (s && req.method === 'GET' && parts.length === 2)
        return json(res, 200, { id: s.id, mode: s.mode, model: s.model, messages: s.messages });
      if (s && req.method === 'DELETE' && parts.length === 2) {
        running.get(s.id)?.abort();
        sessions.delete(s.id);
        return json(res, 200, { ok: true });
      }
      if (s && req.method === 'POST' && parts[2] === 'messages') {
        const b = await readBody(req);
        if (typeof b.input !== 'string' || !b.input.trim()) return json(res, 400, { error: 'input is required' });
        if (running.has(s.id)) return json(res, 409, { error: 'this session is already running a turn' });
        const ac = new AbortController();
        running.set(s.id, ac);
        res.on('close', () => ac.abort()); // client went away: stop the turn
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        const send = (ev: unknown) => res.write(`data: ${JSON.stringify(ev)}\n\n`);
        try {
          for await (const ev of s.run(b.input, {
            signal: ac.signal,
            approve: async (r) => (s.auto && !r.reason ? 'yes' : 'no'),
          }))
            send(ev);
          send({ type: 'end' });
        } catch (e) {
          send({ type: 'error', text: (e as Error)?.message ?? String(e) });
        } finally {
          running.delete(s.id);
          res.end();
        }
        return;
      }
      json(res, 404, { error: 'not found' });
    } catch (e) {
      if (!res.headersSent) json(res, 400, { error: (e as Error)?.message ?? String(e) });
      else res.end();
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(server));
  });
}

export const serverAddress = (s: Server) => {
  const a = s.address() as AddressInfo;
  return `http://${a.address}:${a.port}`;
};
