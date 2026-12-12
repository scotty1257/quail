import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '..');
const DOCS = join(ROOT, 'docs', 'desktop');
const SWIFT = join(ROOT, 'macos', 'QuailApp', 'Sources', 'Quail');

const swiftSource = () =>
  readdirSync(SWIFT, { recursive: true })
    .filter((f) => String(f).endsWith('.swift'))
    .map((f) => readFileSync(join(SWIFT, String(f)), 'utf8'))
    .join('\n');

/** App surfaces the docs have named. Each must be in the app's code, or every sentence naming it must say "planned". */
const SURFACES = [
  'Open Terminal Here',
  'Automation runner',
  'Suggest Shell Command',
  'Utilities',
  'Reveal in Finder',
  'Open Recent',
  'Auto Mode',
  'Open Folder',
  'New Chat',
];

describe('the Mac app docs', () => {
  const source = swiftSource();
  const docs = readdirSync(DOCS)
    .filter((f) => f.endsWith('.md'))
    .map((f) => ({ file: f, text: readFileSync(join(DOCS, f), 'utf8') }));

  it.each(SURFACES)('name %s only if the app has it, or as planned', (surface) => {
    if (source.includes(surface)) return;
    for (const { file, text } of docs)
      for (const sentence of text.split(/(?<=[.!?|])\s+|\n\n/))
        if (sentence.includes(surface)) expect(sentence, `${file}: ${sentence}`).toMatch(/planned/i);
  });

  it('say the app is macOS-only, personal and needs Xcode to build', () => {
    const app = docs.find((d) => d.file === 'app.md')?.text ?? '';
    expect(app).toMatch(/macOS only/i);
    expect(app).toMatch(/personal/i);
    expect(app).toMatch(/Xcode/);
  });
});
