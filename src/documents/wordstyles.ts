import type { OfficePackage } from './package';
import type { Attributes } from './xml';

/** What decides how a paragraph is written, from the paragraph itself or from its style. */
export interface ParagraphLook {
  /** Its level as a heading, from 1; 0 when it says that it is none. */
  heading?: number;
  /** The list it is in, and its level there counted from 0. */
  list?: string;
  level?: number;
}

/** Reads into `look` what the element `name` inside a paragraph's properties says about it. */
export function readLook(look: ParagraphLook, name: string, a: Attributes): void {
  const value = a.get('val') ?? '';
  // Word counts outline levels from 0, and 9 is the level of plain text.
  if (name === 'outlineLvl') look.heading = Number(value) < 9 ? Number(value) + 1 : 0;
  if (name === 'numId') look.list = value;
  if (name === 'ilvl') look.level = Number(value);
}

/** A style's name says that it is a heading in every language: Word translates only what it shows. */
function headingOfName(name: string): number | undefined {
  if (/^title$/i.test(name)) return 1;
  const level = /^heading ([1-9])$/i.exec(name)?.[1];
  return level ? Number(level) : undefined;
}

interface Style extends ParagraphLook {
  basedOn?: string;
}

/** How many styles deep a style's look is searched for: they may be based on each other in a circle. */
const MAX_DEPTH = 20;

/** The styles of a Word document, as far as they make a paragraph a heading or put it in a list. */
export class WordStyles {
  private readonly styles = new Map<string, Style>();

  constructor(pack: OfficePackage, part: string | undefined) {
    if (part === undefined) return;
    let style: Style | undefined;
    pack.read(part, {
      open: (name, a) => {
        if (name === 'style') this.styles.set(a.get('styleId') ?? '', (style = {}));
        if (!style) return;
        if (name === 'name') style.heading ??= headingOfName(a.get('val') ?? '');
        else if (name === 'basedOn') style.basedOn = a.get('val');
        else readLook(style, name, a);
      },
      close: (name) => {
        if (name === 'style') style = undefined;
      },
    });
  }

  /** What a paragraph with style `id` looks like, going by the style and then by the ones it is based on. */
  look(id: string | undefined): ParagraphLook {
    const look: ParagraphLook = {};
    let style = id === undefined ? undefined : this.styles.get(id);
    for (let depth = 0; style && depth < MAX_DEPTH; depth++) {
      look.heading ??= style.heading;
      look.list ??= style.list;
      look.level ??= style.level;
      style = style.basedOn === undefined ? undefined : this.styles.get(style.basedOn);
    }
    return look;
  }
}
