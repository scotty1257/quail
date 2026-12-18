import type { MockupLink, Mockups } from '../mockup/mockups';
import { emptyStore, MockupError, type MockupSummary, summaryOf, versionOf } from '../mockup/store';
import type { ErrorCode } from './protocol/errors';
import type { Frame } from './protocol/frames';
import type { MethodResult } from './protocol/results';

type RequestFrame = Extract<Frame, { kind: 'request' }>;
type Controller = NonNullable<Extract<Frame, { kind: 'event' }>['controller']>;

/** The Mockups pane's methods, which a host serves for a client the hub has checked follows the conversation. */
export type MockupRequest = Extract<
  RequestFrame,
  { method: 'mockup.html' | 'mockup.picture' | 'mockup.open' | 'mockup.pick' | 'mockup.point' | 'mockup.keep' }
>;

/** What serving a mockup request produced, in the host's shape (see SessionHost's Served). */
export type MockupServed =
  | { ok: true; result: MethodResult<MockupRequest['method']> }
  | { ok: false; error: { code: ErrorCode; message: string } };

/** What the host gives the bridge, as for the 3D viewer's ViewerBridge. */
export interface MockupBridgeOptions {
  /** Sends a controller event to every client following the conversation. */
  emit(controller: Controller): void;
  /** How many clients follow the conversation; with none, a picture fails at once instead of waiting (Task 4). */
  viewers(): number;
}

const NO_MOCKUPS = 'This conversation has no mockups.';

/** What mockup.keep says until Keep is built. */
export const KEEP_LATER = 'Keep comes in a later version of quail.';

/**
 * The host's side of the Mockups pane: the MockupLink a conversation's Mockups talks to, and the mockup methods its
 * clients call. One per SessionHost; it follows whichever Mockups the host's current session has.
 *
 * Fails closed. Every set and letter a client names is checked against the store before anything changes, and one
 * that isn't there is refused with the store unchanged. Clients get the store's summary, never its pages: a page is
 * fetched with mockup.html, one version per reply. Nothing a client sends here is the model's or the mockup's: each
 * method is one of the pane's own buttons, and a point's words are quoted as the mockup page's in <context>.
 */
export class MockupBridge implements MockupLink {
  private mockups?: Mockups;
  /** The last summary sent, as JSON; clients start with none, so a conversation with no mockups sends nothing. */
  private announced = JSON.stringify(summaryOf(emptyStore()));

  constructor(private readonly o: MockupBridgeOptions) {}

  /**
   * Links this bridge to a session's mockups, unlinks the ones it followed before, and tells the clients the summary
   * it has now. Called whenever the host's session may have other mockups (open, and every replaceSession): a resumed
   * store is restored before any link exists, so its summary would otherwise never reach a client.
   */
  follow(mockups: Mockups | undefined): void {
    if (this.mockups !== mockups) {
      if (this.mockups?.link === this) this.mockups.link = undefined;
      this.mockups = mockups;
      if (mockups) mockups.link = this;
    }
    if (mockups) this.changed(summaryOf(mockups.store));
  }

  /** The summary clients may see now, for the attach snapshot. */
  state(): MockupSummary {
    return summaryOf(this.mockups?.store ?? emptyStore());
  }

  /** Tells every client the summary, when it differs from the one they were last told. */
  changed(summary: MockupSummary): void {
    const json = JSON.stringify(summary);
    if (json === this.announced) return;
    this.announced = json;
    this.o.emit({ kind: 'mockups.changed', mockups: summary });
  }

  /** Serves a mockup method from a client the hub has already checked follows this conversation. */
  async handle(frame: MockupRequest): Promise<MockupServed> {
    if (frame.method === 'mockup.picture')
      return failure('stale', 'That picture was already answered or is no longer wanted.');
    if (frame.method === 'mockup.keep') return failure('unavailable', KEEP_LATER);
    const mockups = this.mockups;
    if (!mockups) return failure('notFound', NO_MOCKUPS);
    const { set, letter } = frame.params;
    try {
      // Checked before anything changes: the store's own words name the sets or the letters there are.
      versionOf(mockups.store, set, letter);
    } catch (e) {
      if (!(e instanceof MockupError)) throw e;
      return failure(frame.method === 'mockup.html' ? 'notFound' : 'invalid', e.message);
    }
    switch (frame.method) {
      case 'mockup.html': {
        const page = mockups.html(set, letter);
        if (!page) return failure('notFound', NO_MOCKUPS);
        return ok<'mockup.html'>(page);
      }
      case 'mockup.open':
        mockups.ownerOpened(set, letter);
        return ok<'mockup.open'>({});
      case 'mockup.pick':
        mockups.ownerPicked(set, letter);
        return ok<'mockup.pick'>({});
      case 'mockup.point': {
        const { tag, text, path } = frame.params;
        mockups.ownerPointed({ set, letter, tag, text, path });
        return ok<'mockup.point'>({});
      }
    }
  }

  /** Unlinks the conversation's mockups: it is closing. */
  close(): void {
    this.follow(undefined);
  }
}

/** An ok reply to the mockup method named as M, checked against its declared result; every call names M. */
const ok = <M extends MockupRequest['method'] = never>(result: NoInfer<MethodResult<M>>): MockupServed => ({
  ok: true,
  result,
});

function failure(code: ErrorCode, message: string): { ok: false; error: { code: ErrorCode; message: string } } {
  return { ok: false, error: { code, message } };
}
