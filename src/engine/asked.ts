/** The hub's name for one client: one connection of a page, which comes back as another client after a drop. */
export type ClientId = number;

/**
 * The clients a picture was asked of that may still send it. A client that says it can't draw one settles nothing
 * while another may do better, so its reason is final only once nobody is left (viewerlink.ts, mockuplink.ts). One that
 * has gone still counts, until the time is up: a page back after a drop sends the picture that was lost.
 */
export class Asked {
  private readonly left: Set<ClientId>;
  private readonly heard = new Set<ClientId>();

  constructor(clients: readonly ClientId[]) {
    this.left = new Set(clients);
  }

  /**
   * Notes that `from` can't draw it, once however often it says so; returns whether nobody is left. A client that was
   * not asked is a page back after a drop, which sends its answer again: it speaks for one of the asked clients no
   * longer among those that `follow`, and for none when its old connection had been heard already.
   */
  cannotDraw(from: ClientId, follow: readonly ClientId[]): boolean {
    if (!this.heard.has(from)) {
      this.heard.add(from);
      const spokenFor = this.left.has(from) ? from : [...this.left].find((id) => !follow.includes(id));
      if (spokenFor !== undefined) this.left.delete(spokenFor);
    }
    return this.left.size === 0;
  }
}
