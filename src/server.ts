import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import type { Session } from './agent/session';
import type { Config, Mode } from './config';
import { createSession } from './modes';
import { isInside } from './tools/fs';

/** How `quail serve` was started: the token clients must send, and what their sessions may do. */
export interface ServeOptions {
  /** 0 picks a free port. */
  port?: number;
  /** Every request must carry `Authorization: Bearer <token>`. Required: the server won't run without one. */
  token: string;
  /** `quail serve --auto`: only then may a session be created with `auto: true`. */
  allowAuto?: boolean;
  /** The directory the server was started in. Sessions work here or below it. Defaults to `process.cwd()`. */
  root?: string;
}

/**
 * The API token: `--token`, else QUAIL_SERVE_TOKEN, else 24 random bytes. `source` lets the caller print a generated
 * token without echoing one the user chose.
 */
export function serveToken(flag: string | undefined): { token: string; source: 'flag' | 'env' | 'generated' } {
  if (flag) return { token: flag, source: 'flag' };
  const env = process.env.QUAIL_SERVE_TOKEN;
  if (env) return { token: env, source: 'env' };
  return { token: randomBytes(24).toString('base64url'), source: 'generated' };
}

type Refusal = { status: number; error: string; headers?: Record<string, string> };

const sha256 = (s: string) => createHash('sha256').update(s).digest();

/**
 * Whether the Authorization header carries the token. Both sides are hashed first so `timingSafeEqual` always compares
 * equal lengths, and the time taken says nothing about the token's length or where a guess goes wrong.
 */
function tokenMatches(header: string | undefined, tokenHash: Buffer): boolean {
  const m = /^Bearer\s+(.+)$/i.exec(header ?? '');
  return !!m && timingSafeEqual(sha256(m[1]), tokenHash);
}

/** Loopback names on our own port. Anything else is a DNS-rebinding page or a misdirected client. */
function allowedHosts(port: number): Set<string> {
  const names = ['127.0.0.1', 'localhost', '[::1]'];
  return new Set([...names.map((n) => `${n}:${port}`), ...(port === 80 ? names : [])]);
}

const hasBody = (req: IncomingMessage) =>
  req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length'] ?? 0) > 0;

const isJson = (req: IncomingMessage) => /^application\/json\s*(;|$)/i.test(req.headers['content-type'] ?? '');

/**
 * The checks every request passes before routing, in order: Host (DNS rebinding), Origin (browsers), the token, and a
 * JSON content type (so a cross-origin `text/plain` "simple request" can never be parsed as a command).
 */
function refuse(req: IncomingMessage, port: number, tokenHash: Buffer): Refusal | undefined {
  const host = req.headers.host?.toLowerCase();
  if (!host || !allowedHosts(port).has(host))
    return {
      status: 403,
      error: `Host ${JSON.stringify(req.headers.host ?? '')} is not allowed: connect to http://127.0.0.1:${port}. quail serve answers only to loopback names, so a web page can't reach it through DNS rebinding.`,
    };
  if (req.headers.origin !== undefined)
    return {
      status: 403,
      error:
        'Requests from a browser are refused (they carry an Origin header): call the API from a local program such as curl or a script.',
    };
  if (!tokenMatches(req.headers.authorization, tokenHash))
    return {
      status: 401,
      headers: { 'WWW-Authenticate': 'Bearer' },
      error:
        'Missing or wrong token: send Authorization: Bearer <token>, with the token quail serve printed when it started (or the one you gave it with --token or QUAIL_SERVE_TOKEN).',
    };
  if (hasBody(req) && !isJson(req))
    return {
      status: 415,
      error: `The body must be JSON: send it with Content-Type: application/json (got ${JSON.stringify(req.headers['content-type'] ?? 'none')}).`,
    };
  return undefined;
}

/** The session's working directory, or why it's refused: it must exist and be `root` or inside it, after symlinks. */
function sessionCwd(requested: unknown, root: string): { cwd: string } | Refusal {
  const asked = typeof requested === 'string' ? resolve(root, requested) : root;
  let real: string;
  try {
    real = realpathSync(asked);
    if (!statSync(real).isDirectory()) throw new Error('not a directory');
  } catch {
    return { status: 400, error: `cwd ${asked} is not a directory: send a directory inside ${root}.` };
  }
  if (!isInside(root, real))
    return {
      status: 403,
      error: `cwd ${asked} is outside ${root}, the directory quail serve was started in: use a directory inside it, or start quail serve in a parent directory.`,
    };
  return { cwd: real };
}

/**
 * `quail serve`: a small local HTTP API over the agent loop.
 *
 *   POST /sessions                 { mode?, cwd?, model?, auto? }  → { id, mode, model, auto }
 *   POST /sessions/:id/messages    { input }                       → Server-Sent Events, one AgentEvent per event
 *   GET  /sessions/:id                                             → { id, mode, model, messages }
 *   DELETE /sessions/:id
 *
 * A session can edit files and run commands, so the server fails closed: it binds to 127.0.0.1 only, every request
 * needs the bearer token, a loopback Host and no Origin, and bodies must be declared JSON. A session's cwd must be
 * inside `root`. Tool calls that would need a human approval are declined (there is nobody to ask), unless the session
 * was created with auto: true, which only a server started with --auto allows; then the usual permission rules and the
 * sandbox apply.
 */
export function startServer(config: Config, opts: ServeOptions): Promise<Server> {
  if (!opts.token) return Promise.reject(new Error('quail serve needs a token: pass --token or set QUAIL_SERVE_TOKEN'));
  const tokenHash = sha256(opts.token);
  let root: string;
  try {
    root = realpathSync(opts.root ?? process.cwd());
  } catch (e) {
    return Promise.reject(e);
  }
  const sessions = new Map<string, Session>();
  const running = new Map<string, AbortController>();

  const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  };
  const readBody = (req: IncomingMessage) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      let data = '';
      req.on('data', (c) => {
        data += c;
        if (data.length > 5_000_000) reject(new Error('The body is over 5 MB: send a shorter input.'));
      });
      req.on('end', () => {
        try {
          resolve(data ? (JSON.parse(data) as Record<string, unknown>) : {});
        } catch {
          reject(new Error('The body is not valid JSON: check the quoting and commas.'));
        }
      });
      req.on('error', reject);
    });

  const server = createServer(async (req, res) => {
    const refusal = refuse(req, (server.address() as AddressInfo).port, tokenHash);
    if (refusal) return json(res, refusal.status, { error: refusal.error }, refusal.headers);
    const url = new URL(req.url ?? '/', 'http://localhost');
    const parts = url.pathname.split('/').filter(Boolean);
    try {
      if (req.method === 'POST' && parts.length === 1 && parts[0] === 'sessions') {
        const b = await readBody(req);
        if (b.auto === true && !opts.allowAuto)
          return json(res, 403, {
            error:
              'auto: true is off on this server: restart it with quail serve --auto to let sessions approve their own edits and commands.',
          });
        const where = sessionCwd(b.cwd, root);
        if ('error' in where) return json(res, where.status, { error: where.error });
        const mode = (['ask', 'chat', 'code'].includes(String(b.mode)) ? b.mode : 'code') as Mode;
        const s = createSession({
          config,
          mode,
          cwd: where.cwd,
          model: typeof b.model === 'string' ? b.model : undefined,
        });
        s.auto = b.auto === true;
        sessions.set(s.id, s);
        return json(res, 201, { id: s.id, mode: s.mode, model: s.model, auto: s.auto });
      }
      const s = parts[0] === 'sessions' && parts[1] ? sessions.get(parts[1]) : undefined;
      if (parts[0] === 'sessions' && parts[1] && !s)
        return json(res, 404, { error: `No session ${parts[1]}: create one with POST /sessions.` });
      if (s && req.method === 'GET' && parts.length === 2)
        return json(res, 200, { id: s.id, mode: s.mode, model: s.model, messages: s.messages });
      if (s && req.method === 'DELETE' && parts.length === 2) {
        running.get(s.id)?.abort();
        sessions.delete(s.id);
        return json(res, 200, { ok: true });
      }
      if (s && req.method === 'POST' && parts[2] === 'messages') {
        const b = await readBody(req);
        if (typeof b.input !== 'string' || !b.input.trim())
          return json(res, 400, { error: 'input is required: send {"input": "your message"}.' });
        if (running.has(s.id))
          return json(res, 409, { error: 'This session is already running a turn: wait for it to end, or DELETE it.' });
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
      json(res, 404, {
        error: `No route for ${req.method} ${url.pathname}: the API has POST /sessions, GET and DELETE /sessions/:id, and POST /sessions/:id/messages.`,
      });
    } catch (e) {
      if (!res.headersSent) json(res, 400, { error: (e as Error)?.message ?? String(e) });
      else res.end();
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? 4317, '127.0.0.1', () => resolve(server));
  });
}

export const serverAddress = (s: Server) => {
  const a = s.address() as AddressInfo;
  return `http://${a.address}:${a.port}`;
};
