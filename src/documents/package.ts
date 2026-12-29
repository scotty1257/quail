import { posix } from 'node:path';
import { ModelError } from '../model3d/mesh';
import { readZipEntry, type ZipEntry, zipEntries } from '../model3d/read/zip';
import { decodeText } from '../util/filetext';
import { DocumentError } from './text';
import { BrokenXml, type Handlers, walkXml } from './xml';

/**
 * The most that the parts quail reads of one Office file may unpack to. The pictures in it don't count, since they stay
 * packed. A sheet of 700,000 rows came to 168 MB, and took 2.1 s to go through.
 */
const MAX_UNPACKED_BYTES = 200_000_000;

/** Another part that a part names, by what it is to it (`slide`, `styles`). */
interface Relation {
  id: string;
  /** The last word of the relation's type: the rest differs between the two standards of the format. */
  type: string;
  part: string;
}

/** Parts are matched without regard to case, as the format's own rules say. */
const key = (part: string) => part.toLowerCase();

/** A target as it is written in the relations of `part`, as a path in the package. */
function targetPart(part: string, target: string): string {
  const path = target.startsWith('/') ? target : posix.join('/', posix.dirname(part), target);
  return posix.normalize(path).replace(/^\/+/, '');
}

const relationsPart = (part: string) => posix.join(posix.dirname(part), '_rels', `${posix.basename(part)}.rels`);

/** What the model is told of an Office file that can't be taken apart. */
const damagedOffice = (name: string) =>
  new DocumentError(
    `${name} can't be opened: it is damaged, or packed in a way quail doesn't read. Ask the user to open it in the program it is from and save it again, or for another copy.`,
  );

/**
 * An Office file (.docx, .xlsx, .pptx): a zip archive of XML parts that name each other. Every method throws a
 * DocumentError when what it needs is damaged. Nothing is unpacked before its declared size has been counted.
 */
export class OfficePackage {
  private readonly bytes: Uint8Array;
  private readonly name: string;
  private readonly entries = new Map<string, ZipEntry>();
  private unpacked = 0;

  constructor(bytes: Uint8Array, name: string) {
    this.bytes = bytes;
    this.name = name;
    // Of two entries with one name the first counts, as it does for a 3MF file.
    for (const entry of this.ofZip(() => zipEntries(bytes, name)))
      if (!this.entries.has(key(entry.name))) this.entries.set(key(entry.name), entry);
  }

  /** The zip reader's answer. Its errors are worded for 3MF, so a document gets words of its own. */
  private ofZip<T>(read: () => T): T {
    try {
      return read();
    } catch (e) {
      if (e instanceof ModelError) throw damagedOffice(this.name);
      throw e;
    }
  }

  /** Whether the package has this part. */
  has(part: string): boolean {
    return this.entries.has(key(part));
  }

  /** Reads a part's XML through `on`. False when the package doesn't have the part. */
  read(part: string, on: Handlers): boolean {
    const entry = this.entries.get(key(part));
    if (!entry) return false;
    this.unpacked += entry.size;
    if (this.unpacked > MAX_UNPACKED_BYTES)
      throw new DocumentError(
        `${this.name} has more in it than quail opens: its text parts unpack to over ${MAX_UNPACKED_BYTES / 1e6} MB. Ask the user for the part of it that matters, in a file of its own.`,
      );
    const xml = decodeText(Buffer.from(this.ofZip(() => readZipEntry(this.bytes, entry, this.name))));
    try {
      walkXml(xml, on);
    } catch (e) {
      if (e instanceof BrokenXml) throw damagedOffice(this.name);
      throw e;
    }
    return true;
  }

  /** The parts of this package that `part` names, in the order they are written; '' stands for the package itself. */
  relations(part: string): Relation[] {
    const found: Relation[] = [];
    this.read(relationsPart(part), {
      open: (name, attributes) => {
        const [id, type, target] = ['Id', 'Type', 'Target'].map((a) => attributes.get(a));
        if (name !== 'Relationship' || !id || !type || !target || attributes.get('TargetMode') === 'External') return;
        found.push({ id, type: posix.basename(type), part: targetPart(part, target) });
      },
    });
    return found;
  }

  /** The part that holds the document, and what the package says it is. Undefined for a zip of another kind. */
  main(): { part: string; type: string } | undefined {
    if (!this.has('[Content_Types].xml')) return undefined;
    const part = this.relations('').find((r) => r.type === 'officeDocument')?.part;
    return part === undefined ? undefined : { part, type: this.contentType(part) };
  }

  private contentType(part: string): string {
    const extension = key(posix.extname(part).slice(1));
    let own: string | undefined;
    let usual: string | undefined;
    this.read('[Content_Types].xml', {
      open: (name, attributes) => {
        const type = attributes.get('ContentType');
        if (name === 'Override' && key(attributes.get('PartName') ?? '') === `/${key(part)}`) own ??= type;
        if (name === 'Default' && key(attributes.get('Extension') ?? '') === extension) usual ??= type;
      },
    });
    return own ?? usual ?? '';
  }
}
