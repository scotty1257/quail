// Makes the built Quail.app the Mac's default app for Markdown files, so double-clicking a .md file in Finder (or
// `open notes.md`) opens it in Quail.
//
//   npm run desktop:default-markdown      after npm run desktop:app has built the app
//
// It registers the app with Launch Services, so macOS reads its document types, then asks NSWorkspace to make it the
// default for the Markdown type. Rebuilding keeps the default: Launch Services remembers the bundle id, not the build.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { APP_BUNDLE_ID, MARKDOWN_TYPE } from './desktop-package.mjs';

const LSREGISTER =
  '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';

/**
 * The Swift program that makes `app` the default for MARKDOWN_TYPE and prints the app that now opens a .md file.
 * NSWorkspace's setDefaultApplication (macOS 12) is the supported way; it reports through a completion handler, so
 * the program waits for it.
 */
export function defaultAppProgram(app) {
  return [
    'import AppKit',
    'import UniformTypeIdentifiers',
    `let app = URL(fileURLWithPath: ${JSON.stringify(app)})`,
    `guard let type = UTType(${JSON.stringify(MARKDOWN_TYPE)}) else { print("unknown type"); exit(1) }`,
    'let done = DispatchSemaphore(value: 0)',
    'var failure: Error?',
    'NSWorkspace.shared.setDefaultApplication(at: app, toOpen: type) { error in failure = error; done.signal() }',
    'done.wait()',
    'if let failure { print("failed: \\(failure.localizedDescription)"); exit(1) }',
    'let md = UTType(filenameExtension: "md")',
    'let opener = md.flatMap { NSWorkspace.shared.urlForApplication(toOpen: $0) }',
    'print("md type: \\(md?.identifier ?? "none")")',
    'print("opens with: \\(opener?.path ?? "none")")',
  ].join('\n');
}

/**
 * The app bundles Launch Services knows, from `lsregister -dump`. Old builds in worktrees share Quail's bundle id, and
 * Launch Services may hand a .md file to any of them, so the copies other than the one being made default are
 * unregistered first (their files stay).
 */
export function registeredApps(dump) {
  const paths = new Set();
  for (const match of dump.matchAll(/^\s*path:\s+(\/.+?\.app)(?:\s+\(0x[0-9a-f]+\))?\s*$/gm)) paths.add(match[1]);
  return [...paths];
}

function bundleId(app) {
  try {
    return execFileSync('plutil', ['-extract', 'CFBundleIdentifier', 'raw', join(app, 'Contents', 'Info.plist')], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return undefined;
  }
}

/** Unregisters every other app with Quail's bundle id, so Launch Services opens Markdown with this build. */
function unregisterOtherCopies(app) {
  const dump = execFileSync(LSREGISTER, ['-dump'], { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 });
  for (const other of registeredApps(dump)) {
    if (other === app || bundleId(other) !== APP_BUNDLE_ID) continue;
    execFileSync(LSREGISTER, ['-u', other]);
    console.log(`Unregistered an older copy: ${other}`);
  }
}

function main() {
  const repo = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
  const app = join(repo, 'dist', 'Quail-darwin-arm64', 'Quail.app');
  if (!existsSync(app)) {
    console.error(`There is no ${app}. Build it with npm run desktop:app, then run this again.`);
    process.exit(1);
  }
  unregisterOtherCopies(app);
  execFileSync(LSREGISTER, ['-f', app]);
  const dir = mkdtempSync(join(tmpdir(), 'quail-default-'));
  try {
    const program = join(dir, 'default.swift');
    writeFileSync(program, defaultAppProgram(app));
    process.stdout.write(execFileSync('swift', [program], { encoding: 'utf8' }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  console.log('Quail is now the default app for Markdown files.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
