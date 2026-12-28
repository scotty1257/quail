/** What an error says, for the log. What is kept for the owner goes through asSentence() of src/autonomy/run.ts. */
export const saidBy = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * What goes wrong in the keeper, by the thing it goes wrong with. A pass comes every 15 seconds, so the same trouble is
 * logged once until it is over or another one takes its place.
 */
export class Troubles {
  private readonly last = new Map<string, { said: string; times: number }>();

  constructor(private readonly log: (line: string) => void) {}

  /** Notes that `about` went wrong. Gives back how many times in a row that is. */
  note(about: string, e: unknown): number {
    const said = saidBy(e);
    const last = this.last.get(about);
    if (last?.said !== said) this.log(`${about}: ${said}`);
    const times = (last?.times ?? 0) + 1;
    this.last.set(about, { said, times });
    return times;
  }

  /** `about` went well, so its next trouble is a new one. */
  over(about: string): void {
    this.last.delete(about);
  }

  /** Does the same with each of them. One that throws is noted by its own name and holds up none of the others. */
  forEach<T>(all: Iterable<T>, about: (one: T) => string, work: (one: T) => void): void {
    for (const one of all) {
      try {
        work(one);
        this.over(about(one));
      } catch (e) {
        this.note(about(one), e);
      }
    }
  }

  /** Does one thing. What it throws is noted and goes no further, so that what comes after it is done all the same. */
  async during(about: string, work: () => unknown): Promise<void> {
    try {
      await work();
      this.over(about);
    } catch (e) {
      this.note(about, e);
    }
  }
}
