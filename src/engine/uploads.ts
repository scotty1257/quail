import { MoneyRefusal } from '../money/refusal';
import { UPLOAD_LIMITS } from './protocol/version';

/** One statement on its way in, a part at a time. */
interface Upload {
  /** The parts by number, from 1. */
  texts: Map<number, string>;
  /** How many there will be. */
  parts: number;
  /** It was over the limit: its text is gone, and what else of it arrives is refused too. */
  isTooLarge: boolean;
  timer: NodeJS.Timeout;
}

/** How many names of uploads that ran out are remembered, to say so. */
const EXPIRED_KEPT = 20;

/**
 * The statements one client is importing, in memory alone: the text is let go UPLOAD_LIMITS.keptMs after it was last
 * asked for, once it is imported, and when the client goes. A refusal says what to do and never quotes the text.
 */
export class StatementUploads {
  private readonly uploads = new Map<string, Upload>();
  private readonly expired = new Set<string>();

  /**
   * Keeps a part, in place of the same one sent before, and says how many are there. Parts come in any order. One that
   * says another number of parts begins the upload again.
   */
  add({ upload: id, part, parts, text }: { upload: string; part: number; parts: number; text: string }): number {
    const known = this.uploads.get(id);
    const upload = known?.parts === parts ? known : this.begin(id, parts);
    upload.timer.refresh();
    if (!upload.isTooLarge) upload.texts.set(part, text);
    if (bytesOf(upload) > UPLOAD_LIMITS.bytes) {
      upload.isTooLarge = true;
      upload.texts.clear();
    }
    refuseTooLarge(upload);
    return upload.texts.size;
  }

  /** The whole text. */
  text(id: string): string {
    const upload = this.uploads.get(id);
    if (!upload)
      throw new MoneyRefusal(
        this.expired.has(id)
          ? `Quail keeps a statement for ${UPLOAD_LIMITS.keptMs / 60_000} minutes, and those are over. Choose the file again.`
          : "Quail doesn't have that file any more. Look whether its transactions are there. If not, choose it again.",
      );
    refuseTooLarge(upload);
    const texts = Array.from({ length: upload.parts }, (_, i) => upload.texts.get(i + 1));
    if (!texts.every((text) => text !== undefined))
      throw new MoneyRefusal('A part of the file did not arrive. Choose the file again.');
    upload.timer.refresh();
    return texts.join('');
  }

  remove(id: string): void {
    clearTimeout(this.uploads.get(id)?.timer);
    this.uploads.delete(id);
  }

  clear(): void {
    for (const id of [...this.uploads.keys()]) this.remove(id);
  }

  /** A new upload; the oldest gives way when there are too many. */
  private begin(id: string, parts: number): Upload {
    this.remove(id);
    this.expired.delete(id);
    const [oldest] = this.uploads.keys();
    if (oldest !== undefined && this.uploads.size >= UPLOAD_LIMITS.kept) this.remove(oldest);
    const timer = setTimeout(() => this.expire(id), UPLOAD_LIMITS.keptMs);
    timer.unref(); // the engine may quit meanwhile
    const upload = { texts: new Map(), parts, isTooLarge: false, timer };
    this.uploads.set(id, upload);
    return upload;
  }

  private expire(id: string): void {
    this.remove(id);
    this.expired.add(id);
    const [oldest] = this.expired;
    if (oldest !== undefined && this.expired.size > EXPIRED_KEPT) this.expired.delete(oldest);
  }
}

function refuseTooLarge({ isTooLarge }: Upload): void {
  if (isTooLarge)
    throw new MoneyRefusal(
      `A statement can be at most ${UPLOAD_LIMITS.bytes / 1024 ** 2} MiB. Export a shorter period, then try again.`,
    );
}

const bytesOf = ({ texts }: Upload): number =>
  [...texts.values()].reduce((sum, text) => sum + Buffer.byteLength(text), 0);
