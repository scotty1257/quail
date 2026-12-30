import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { PhoneAnswer, Posted } from '../../src/doorbell/types';
import { Doorbell, type Given, handleDoorbell } from '../../src/web/doorbell';
import { issueDeviceToken } from '../../src/web/passkeys';
import type { PushNote } from '../../src/web/push';

/**
 * quail web's doorbell routes (src/web/doorbell.ts) on 127.0.0.1, for the Mac's side (src/doorbell/mac.ts) to talk to
 * as it talks to quail.fly: with the token in `token`, at `url`. The list stays in memory, as on the server. Beside the
 * routes it can do what a server that was taken over could: answer as the phone without its checks, send one answer
 * twice, change a card it shows, forget everything (a restart), and go away.
 *
 * The token is issued in the test's database, so a test that uses this stubs QUAIL_DB first.
 */
export class FakeDoorbellServer {
  /** What the server rang, as push would have sent it. */
  readonly rung: PushNote[] = [];
  private bell: Doorbell;
  private constructor(
    private readonly server: Server,
    readonly url: string,
    readonly token: string,
    private readonly o: { now: () => number; answerWaitMs: number },
  ) {
    this.bell = this.newBell();
  }

  /** Starts one. `answerWaitMs`: how long the Mac's request for answers waits, 200 ms unless given. */
  static async start(o: { now?: () => number; answerWaitMs?: number } = {}): Promise<FakeDoorbellServer> {
    const now = o.now ?? Date.now;
    const served: { fake?: FakeDoorbellServer } = {};
    const server = createServer((req, res) => {
      // The routes answer at the server's public Host; the Mac calls the fake at its own address.
      req.headers.host = 'quail.example';
      const bell = served.fake?.bell;
      if (!bell) return void res.writeHead(503).end();
      void handleDoorbell(req, res, bell).then((done) => {
        if (!done) res.writeHead(404).end();
      });
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    const { port } = server.address() as AddressInfo;
    const token = issueDeviceToken('Mac', now());
    served.fake = new FakeDoorbellServer(server, `http://127.0.0.1:${port}`, token, {
      now,
      answerWaitMs: o.answerWaitMs ?? 200,
    });
    return served.fake;
  }

  private newBell(): Doorbell {
    return new Doorbell({
      origin: 'https://quail.example',
      now: this.o.now,
      ring: async (n) => {
        this.rung.push(n);
        return true;
      },
      answerWaitMs: this.o.answerWaitMs,
      pickupMs: 500,
    });
  }

  /** The list the Mac put last, whole. */
  cards(): readonly Posted[] {
    return this.bell.list();
  }

  /**
   * Answers as the phone would, with none of the server's checks: `had` when a Mac that waits had it within half a
   * second, else `waits`.
   */
  answer(a: PhoneAnswer): Promise<Given> {
    return this.bell.give(a);
  }

  /** The same answer twice, as a server replaying it would. */
  async answerTwice(a: PhoneAnswer): Promise<void> {
    await this.bell.give(a);
    await this.bell.give(a);
  }

  /** Changes a card in the list the phone sees, as a server that was taken over could. */
  changeCard(name: string, change: (card: Posted) => Posted): void {
    this.bell.put(this.bell.list().map((c) => (c.name === name ? change(c) : c)));
  }

  /** Forgets the list and every answer, as a restart does; a Mac that waits for answers is answered with none. */
  restart(): void {
    this.bell.stop();
    this.bell = this.newBell();
  }

  /** Stops answering at all: the Mac's requests fail. */
  goAway(): Promise<void> {
    this.bell.stop();
    this.server.closeAllConnections();
    return new Promise((ok) => this.server.close(() => ok()));
  }
}
