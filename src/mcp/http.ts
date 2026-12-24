import { expandEnvRefs, missingEnvRefs } from '../util/childenv';
import { holdsSignIn, shownHost, withoutOwnKey, withShownAddresses } from '../util/http';
import { headText } from '../util/text';
import {
  type McpServerConfig,
  type McpTransport,
  type OutgoingMessage,
  PROTOCOL,
  type TransportEvents,
} from './transport';

/** How long a notification's POST (which nobody waits on) or the closing DELETE may stay open. */
const FIRE_AND_FORGET_MS = 10_000;

/** MCP over streamable HTTP: one POST per message; JSON or SSE replies; the session in Mcp-Session-Id. */
export class HttpTransport implements McpTransport {
  /** Every open HTTP fetch, so stop() can close them all. */
  private inflight = new Set<AbortController>();
  private sessionId?: string;
  private ready = false;
  /** The handshake that is replacing a forgotten session, while it runs. */
  private renewal?: Promise<boolean>;

  constructor(
    private cfg: McpServerConfig,
    private events: TransportEvents,
  ) {}

  get alive() {
    return this.ready;
  }

  connect() {}

  initialized() {
    this.ready = true;
  }

  send(body: OutgoingMessage) {
    void this.postGuarded(body);
  }

  stop() {
    for (const ac of this.inflight) ac.abort();
    this.inflight.clear();
    if (this.sessionId)
      void fetch(this.cfg.url!, {
        method: 'DELETE',
        headers: this.headers(),
        signal: AbortSignal.timeout(FIRE_AND_FORGET_MS),
      }).catch(() => {});
  }

  /** Environment variables named in `headers` that aren't set (reported with an auth failure). */
  private missingEnv(): string[] {
    return missingEnvRefs(Object.values(this.cfg.headers ?? {}));
  }

  private headers(): Record<string, string> {
    const extra = Object.fromEntries(Object.entries(this.cfg.headers ?? {}).map(([k, v]) => [k, expandEnvRefs(v)]));
    return {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(this.sessionId ? { 'mcp-session-id': this.sessionId } : {}),
      ...(this.ready ? { 'mcp-protocol-version': PROTOCOL } : {}),
      ...extra,
    };
  }

  /**
   * Run one POST with its own AbortController. A request's controller is handed to its pending entry, so the timeout
   * and an interrupt close the connection; a notification's closes itself after FIRE_AND_FORGET_MS. Nothing escapes:
   * send() doesn't await this, and an unhandled rejection would make Node exit quail.
   */
  private async postGuarded(body: OutgoingMessage) {
    const ac = new AbortController();
    this.inflight.add(ac);
    // Only a request of quail's own: the answer to a server's ping carries the server's id, which may be the same number.
    const id = typeof body.id === 'number' && body.method !== undefined ? body.id : undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (id === undefined || !this.events.onRequestOpened(id, ac)) {
      timer = setTimeout(() => ac.abort(), FIRE_AND_FORGET_MS);
      timer.unref?.();
    }
    const fail = (why: string) => {
      if (id !== undefined) this.events.onRequestFailed(id, why);
    };
    try {
      await this.post(body, ac.signal, fail);
    } catch (e) {
      fail(`the reply broke: ${(e as Error).message}`);
    } finally {
      clearTimeout(timer);
      this.inflight.delete(ac);
    }
  }

  /**
   * Re-run the handshake after the server forgot `sent`. Requests that hit the same 404 share one handshake, and one
   * that arrives after it has finished just takes its result.
   */
  private renew(sent: string): Promise<boolean> {
    if (!this.renewal && this.sessionId !== sent) return Promise.resolve(this.ready);
    this.renewal ??= this.reinitialize();
    return this.renewal;
  }

  /** Drop the forgotten session, handshake again, and report whether that worked (the server is down otherwise). */
  private async reinitialize(): Promise<boolean> {
    this.sessionId = undefined;
    const ok = await this.events.onSessionLost();
    this.ready = ok;
    this.renewal = undefined;
    return ok;
  }

  /**
   * One POST; the reply is empty (202, for a notification), JSON, or an SSE stream of messages. A 404 to a request that
   * carried a session means the server forgot it: renew once and resend (`retry` is false for the resend, so a second
   * 404 just fails). `fail` is called for every reply that has ended, and does nothing once the request was answered.
   */
  private async post(
    body: OutgoingMessage,
    signal: AbortSignal,
    fail: (why: string) => void,
    retry = true,
  ): Promise<void> {
    const sent = this.sessionId;
    let res: Response;
    try {
      res = await fetch(this.cfg.url!, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(body),
        signal,
      });
    } catch (e) {
      const why = holdsSignIn(this.cfg.url!)
        ? "quail can't use an address with a user name or password in it; give the key in its headers"
        : withShownAddresses((e as Error).message, shownHost);
      return fail(`can't reach ${shownHost(this.cfg.url!)}: ${why}`);
    }
    if (res.status === 404 && sent !== undefined) {
      if (retry && (await this.renew(sent))) return this.post(body, signal, fail, false);
      this.ready = false;
    }
    const sid = res.headers.get('mcp-session-id');
    if (sid) this.sessionId = sid;
    if (!res.ok) {
      // An unset $NAME leaves a header like `Bearer `: some servers call that 401, others (GitHub) a 400.
      const missing = res.status >= 400 && res.status < 500 ? this.missingEnv() : [];
      const auth = missing.length
        ? ` (${missing.map((n) => `$${n}`).join(', ')} not set)`
        : res.status === 401 || res.status === 403
          ? ' (check headers / token)'
          : '';
      const reply = withoutOwnKey(await res.text().catch(() => ''), this.cfg.url!, true);
      return fail(`HTTP ${res.status}${auth}: ${reply.slice(0, 200)}`);
    }
    const type = res.headers.get('content-type') ?? '';
    if (type.includes('text/event-stream') && res.body) {
      try {
        for await (const data of sseData(res.body as unknown as AsyncIterable<Uint8Array>)) this.events.onText(data);
      } catch (e) {
        return fail(`the reply stream broke: ${(e as Error).message}`);
      }
      // A stream that closed without our answer would otherwise wait out the whole timeout.
      return fail('the server closed the reply stream without answering');
    }
    let text: string;
    try {
      text = await res.text();
    } catch (e) {
      return fail(`the reply broke: ${(e as Error).message}`);
    }
    this.events.onText(text);
    // As with a stream: nothing more is coming, so a request this left unanswered would wait out its whole timeout.
    fail(unansweredWhy(withoutOwnKey(text, this.cfg.url!, true), type));
  }
}

/** Why a request whose reply has arrived is still unanswered: a sign-in page, an empty body or other text. */
function unansweredWhy(text: string, type: string): string {
  const body = text.trim();
  const start = headText(body, 200);
  if (!body) return "the reply was empty, not JSON; check the server's url";
  if (type.includes('text/html') || body.startsWith('<'))
    return "the reply was a web page, not JSON; check the server's url and headers (it may want you to sign in)";
  if (/^[[{]/.test(body)) return `the reply didn't answer the request: ${start}`;
  return `the reply was not JSON: ${start}`;
}

/** The data of each server-sent event in a stream, `data:` lines joined; events without data are skipped. */
export async function* sseData(body: AsyncIterable<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of body) {
    buf += decoder.decode(chunk, { stream: true });
    let end: number;
    while ((end = buf.search(/\r?\n\r?\n/)) >= 0) {
      const event = buf.slice(0, end);
      buf = buf.slice(end).replace(/^\r?\n\r?\n/, '');
      const data = event
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).replace(/^ /, ''))
        .join('\n');
      if (data) yield data;
    }
  }
}
