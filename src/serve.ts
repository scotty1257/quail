import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { eventForOutside } from './agent/request';
import type { Session } from './agent/session';
import { note } from './cli/print';
import { type Config, MODES, type Mode } from './config';
import { letGoOfModel } from './models/inuse';
import { createSession } from './modes';
import { settingsProblems } from './settings';
import { isInside } from './tools/fs';
import { QUAIL_VERSION } from './version';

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
  /** A session nobody has used for this long is forgotten, and its turn aborted. Defaults to 30 minutes. */
  sessionIdleMs?: number;
  /** At most this many sessions at once; POST /sessions answers 429 beyond it. Defaults to 32. */
  maxSessions?: number;
}

/** The largest request body read, in bytes. */
const MAX_BODY_BYTES = 5_000_000;
/** How long an oversized body is discarded after the 413, so the client sees the answer, before the socket closes. */
const OVERSIZE_GRACE_MS = 500;
const DEFAULT_IDLE_MS = 30 * 60_000;
const DEFAULT_MAX_SESSIONS = 32;

/** A request refused while it was being read: the status to answer with and the message. */
class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * A request body as JSON. Counts bytes, and past MAX_BODY_BYTES stops reading at once with a 413: the caller answers
 * and then closes the connection, so an oversized upload can't keep the server buffering.
 */
function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    const onData = (c: Buffer) => {
      bytes += c.length;
      if (bytes <= MAX_BODY_BYTES) return void chunks.push(c);
      req.off('data', onData);
      req.pause();
      reject(new HttpError(413, 'The body is over 5 MB: send a shorter input.'));
    };
    req.on('data', onData);
    req.on('end', () => {
      if (bytes > MAX_BODY_BYTES) return;
      const data = Buffer.concat(chunks).toString('utf8');
      let parsed: unknown;
      try {
        parsed = data ? JSON.parse(data) : {};
      } catch {
        return reject(new HttpError(400, 'The body is not valid JSON: check the quoting and commas.'));
      }
      // Handlers read fields off it: `null`, an array or a string would throw or pass for an empty request.
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
        return reject(new HttpError(400, 'The body must be a JSON object, such as {"mode": "chat"}.'));
      resolve(parsed as Record<string, unknown>);
    });
    req.on('error', reject);
  });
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
 * `GET /health`: whether the server is up, and its version. It answers without the token so a script or launchd can
 * check on the server, and says nothing else; the Host and Origin checks still apply. The path is compared as it was
 * sent, not parsed: this runs before the token check, on whatever a stranger's request holds.
 */
function isHealthCheck(req: IncomingMessage): boolean {
  return req.method === 'GET' && req.url?.split('?')[0] === '/health';
}

/** The address a request asks for, or undefined when it can't be read: `//` and `http://[` arrive as they were sent. */
function targetOf(req: IncomingMessage): URL | undefined {
  try {
    return new URL(req.url ?? '/', 'http://localhost');
  } catch {
    return undefined;
  }
}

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
  if (!isHealthCheck(req) && !tokenMatches(req.headers.authorization, tokenHash))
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
 *   POST /sessions                 { mode?, cwd?, model?, auto? }  → { id, mode, model, auto, settingsProblems }
 *   POST /sessions/:id/messages    { input }                       → Server-Sent Events, one AgentEvent per event
 *   GET  /sessions/:id                                             → { id, mode, model, messages }
 *   DELETE /sessions/:id
 *
 * A session can edit files and run commands, so the server fails closed: it binds to 127.0.0.1 only, every request
 * needs the bearer token, a loopback Host and no Origin, and bodies must be declared JSON. A session's cwd must be
 * inside `root`. Tool calls that would need a human approval are declined (there is nobody to ask), unless the session
 * was created with auto: true, which only a server started with --auto allows; then the usual permission rules and the
 * sandbox apply. `settingsProblems` is a list of texts that say which rules, hooks and checks of the session's settings
 * don't apply, empty when all do; the server prints each once. A request that fails ends only itself: nothing thrown
 * while answering one reaches Node, which would stop every session with the process.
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
  const idleMs = opts.sessionIdleMs ?? DEFAULT_IDLE_MS;
  const maxSessions = opts.maxSessions ?? DEFAULT_MAX_SESSIONS;
  /** When each session was last used: a request for it, or an event its turn streamed. */
  const lastUsed = new Map<string, number>();
  const touch = (id: string) => {
    if (sessions.has(id)) lastUsed.set(id, Date.now());
  };
  const forget = (id: string) => {
    const s = sessions.get(id);
    running.get(id)?.abort();
    running.delete(id);
    sessions.delete(id);
    lastUsed.delete(id);
    if (s) letGoOfModel(s);
    // Language servers and jobs are per folder: stop them with the last session there, not while another uses them.
    if (s && ![...sessions.values()].some((o) => o.cwd === s.cwd)) s.close();
  };
  /** Forget every session idle past the TTL, aborting its turn if one is still running (a stuck model). */
  const sweep = () => {
    const now = Date.now();
    for (const [id, at] of lastUsed) if (now - at >= idleMs) forget(id);
  };
  const sweeper = setInterval(sweep, Math.min(idleMs, 60_000));
  sweeper.unref();

  const printed = new Set<string>();
  /** The rules, hooks and checks that don't apply in a session, printed here once each: no person sees the reply. */
  const problemsOf = (s: Session): string[] => {
    const problems = settingsProblems(s);
    for (const text of problems.filter((p) => !printed.has(p))) {
      printed.add(text);
      console.error(`quail serve: ${text}`);
    }
    return problems;
  };

  const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  };

  /** The answer to a request whose handling threw: a 500, or the connection closed if an answer had already begun. */
  const abandon = (res: ServerResponse, error: unknown) => {
    note(`quail serve: a request failed: ${error instanceof Error ? error.message : String(error)}`);
    if (res.headersSent) res.destroy();
    else json(res, 500, { error: 'The server could not finish that. Try again, and check what quail serve printed.' });
  };

  const answer = async (req: IncomingMessage, res: ServerResponse) => {
    const refusal = refuse(req, (server.address() as AddressInfo).port, tokenHash);
    if (refusal) return json(res, refusal.status, { error: refusal.error }, refusal.headers);
    if (isHealthCheck(req)) return json(res, 200, { status: 'ok', version: QUAIL_VERSION });
    const url = targetOf(req);
    if (!url)
      return json(res, 400, { error: `Can't read the path ${JSON.stringify(req.url)}: send one like /sessions.` });
    const parts = url.pathname.split('/').filter(Boolean);
    try {
      if (req.method === 'POST' && parts.length === 1 && parts[0] === 'sessions') {
        const b = await readBody(req);
        sweep();
        if (sessions.size >= maxSessions)
          return json(res, 429, {
            error: `This server already has ${maxSessions} sessions: DELETE /sessions/:id for ones you're done with, or wait for idle ones to expire after ${Math.round(idleMs / 60_000)} minutes.`,
          });
        if (b.auto === true && !opts.allowAuto)
          return json(res, 403, {
            error:
              'auto: true is off on this server: restart it with quail serve --auto to let sessions approve their own edits and commands.',
          });
        // Fails closed: a mode, cwd or model it can't read is refused, never replaced by a default (an unknown mode
        // used to become code, the one that can edit and run commands).
        if (b.mode !== undefined && !MODES.includes(b.mode as Mode))
          return json(res, 400, { error: `mode must be one of ${MODES.join(', ')}; leave it out for code.` });
        for (const field of ['cwd', 'model'] as const)
          if (b[field] !== undefined && typeof b[field] !== 'string')
            return json(res, 400, { error: `${field} must be a string.` });
        const where = sessionCwd(b.cwd, root);
        if ('error' in where) return json(res, where.status, { error: where.error });
        const mode = (b.mode ?? 'code') as Mode;
        const s = createSession({
          config,
          mode,
          cwd: where.cwd,
          model: typeof b.model === 'string' ? b.model : undefined,
          // No screen tool: a client of this server is a program holding the token, not the person at the Mac. With
          // --auto it approves its own exec calls, so it could click and type in any app on the user's desktop.
          screen: false,
          browser: false, // for the same reason: it could use every site the owner is signed in to there
        });
        s.auto = b.auto === true;
        sessions.set(s.id, s);
        touch(s.id);
        const problems = problemsOf(s);
        return json(res, 201, { id: s.id, mode: s.mode, model: s.model, auto: s.auto, settingsProblems: problems });
      }
      const s = parts[0] === 'sessions' && parts[1] ? sessions.get(parts[1]) : undefined;
      if (s) touch(s.id);
      if (parts[0] === 'sessions' && parts[1] && !s)
        return json(res, 404, { error: `No session ${parts[1]}: create one with POST /sessions.` });
      if (s && req.method === 'GET' && parts.length === 2)
        return json(res, 200, {
          id: s.id,
          mode: s.mode,
          model: s.model,
          messages: s.conversation.forReaders(),
        });
      if (s && req.method === 'DELETE' && parts.length === 2) {
        forget(s.id);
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
        const send = (ev: unknown) => {
          touch(s.id);
          res.write(`data: ${JSON.stringify(ev)}\n\n`);
        };
        try {
          for await (const ev of s.run(b.input, {
            signal: ac.signal,
            // A program sent this text: a search may be planned from it, but it is not kept as the owner's words.
            searchFor: b.input,
            approve: async (r) => (s.auto && !r.reason ? 'yes' : 'no'),
          }))
            send(eventForOutside(ev));
          send({ type: 'end' });
        } catch (e) {
          send({ type: 'error', text: (e as Error)?.message ?? String(e) });
        } finally {
          if (running.get(s.id) === ac) running.delete(s.id);
          res.end();
        }
        return;
      }
      json(res, 404, {
        error: `No route for ${req.method} ${url.pathname}: the API has GET /health, POST /sessions, GET and DELETE /sessions/:id, and POST /sessions/:id/messages.`,
      });
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 400;
      if (status === 413) {
        // Answer, then close. Closing with unread bytes queued makes the kernel send a reset, which can wipe out the
        // 413 before the client reads it, so the rest is discarded (never buffered) for a moment first.
        res.on('finish', () => {
          req.resume();
          setTimeout(() => req.destroy(), OVERSIZE_GRACE_MS).unref();
        });
        return json(res, 413, { error: (e as Error).message });
      }
      if (!res.headersSent) json(res, status, { error: (e as Error)?.message ?? String(e) });
      else res.end();
    }
  };

  const server = createServer((req, res) => {
    answer(req, res).catch((e) => abandon(res, e));
  });
  server.on('close', () => clearInterval(sweeper));

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? 4317, '127.0.0.1', () => {
      // A later error (no file descriptors left to accept with) is logged: unheard, it would end the process.
      server.off('error', reject);
      server.on('error', (e) => note(`quail serve: the server reported an error: ${e.message}`));
      resolve(server);
    });
  });
}

export const serverAddress = (s: Server) => {
  const a = s.address() as AddressInfo;
  return `http://${a.address}:${a.port}`;
};
