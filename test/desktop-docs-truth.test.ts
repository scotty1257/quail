import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '..');
const DOCS = join(ROOT, 'docs', 'desktop');

/**
 * The code of both desktop front ends: the SwiftUI app (until it is retired) and the Electron app, whose main process
 * is electron/ and whose pages are the web client in web/src.
 */
const APP_SOURCES = [
  { dir: join(ROOT, 'macos', 'QuailApp', 'Sources', 'Quail'), extensions: ['.swift'] },
  { dir: join(ROOT, 'electron'), extensions: ['.ts'] },
  { dir: join(ROOT, 'web', 'src'), extensions: ['.ts', '.tsx'] },
];

const appSource = () =>
  APP_SOURCES.flatMap(({ dir, extensions }) =>
    readdirSync(dir, { recursive: true })
      .map(String)
      .filter((f) => extensions.some((ext) => f.endsWith(ext)))
      .map((f) => readFileSync(join(dir, f), 'utf8')),
  ).join('\n');

/** App surfaces the docs have named. Each must be in the apps' code, or every sentence naming it must say "planned". */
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

describe('the desktop app docs', () => {
  const source = appSource();
  const docs = readdirSync(DOCS)
    .filter((f) => f.endsWith('.md'))
    .map((f) => ({ file: f, text: readFileSync(join(DOCS, f), 'utf8') }));
  const doc = (file: string) => docs.find((d) => d.file === file)?.text ?? '';

  it.each(SURFACES)('name %s only if an app has it, or as planned', (surface) => {
    if (source.includes(surface)) return;
    for (const { file, text } of docs)
      for (const sentence of text.split(/(?<=[.!?|])\s+|\n\n/))
        if (sentence.includes(surface)) expect(sentence, `${file}: ${sentence}`).toMatch(/planned/i);
  });

  it('say the SwiftUI app is macOS-only, personal and needs Xcode to build', () => {
    const swiftApp = doc('swift-app.md');
    expect(swiftApp).toMatch(/macOS only/i);
    expect(swiftApp).toMatch(/personal/i);
    expect(swiftApp).toMatch(/Xcode/);
  });

  it('say the Electron app is personal, built with npm run desktop:app and signed with Quail Local Signing', () => {
    const app = doc('app.md');
    expect(app).toMatch(/personal/i);
    expect(app).toContain('`npm run desktop:app`');
    expect(app).toContain('Quail Local Signing');
  });
});
