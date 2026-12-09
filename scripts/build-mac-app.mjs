// Builds dist/Quail.app: the SwiftPM app in macos/QuailApp wrapped in an app bundle, with the engine it runs.
//
//   node scripts/build-mac-app.mjs                       a development build that runs this checkout's engine
//   node scripts/build-mac-app.mjs --bundle-node <node>  a self-contained build carrying its own Node (see
//                                                        docs/desktop/bundling.md; <node> must be an official
//                                                        nodejs.org build)
//
// SwiftUI's property wrappers are macros on current SDKs, and their plugin ships only with Xcode, so the Swift build
// uses Xcode's toolchain (DEVELOPER_DIR) when /Applications/Xcode.app exists, whatever xcode-select points at.

import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('..', import.meta.url));
const pkg = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'));
const appPackage = join(repo, 'macos', 'QuailApp');
const app = join(repo, 'dist', 'Quail.app');
const contents = join(app, 'Contents');
const resources = join(contents, 'Resources');

const args = process.argv.slice(2);
const bundleNodeAt = args.indexOf('--bundle-node');
const bundleNode = bundleNodeAt === -1 ? undefined : args[bundleNodeAt + 1];
if (bundleNodeAt !== -1 && !bundleNode) fail('--bundle-node needs the path of an official Node binary.');

const swiftEnv = { ...process.env };
const xcode = '/Applications/Xcode.app/Contents/Developer';
if (!swiftEnv.DEVELOPER_DIR && existsSync(xcode)) swiftEnv.DEVELOPER_DIR = xcode;

step('Building the engine (dist/desktop-helper.js)');
run('node', [join(repo, 'scripts', 'build.mjs')], { cwd: repo });

step('Building the app (swift build -c release)');
run('swift', ['build', '-c', 'release', '--package-path', appPackage, '--product', 'Quail'], { env: swiftEnv });
const binDir = execFileSync('swift', ['build', '-c', 'release', '--package-path', appPackage, '--show-bin-path'], {
  env: swiftEnv,
  encoding: 'utf8',
}).trim();

step(`Assembling ${app}`);
rmSync(app, { recursive: true, force: true });
mkdirSync(join(contents, 'MacOS'), { recursive: true });
mkdirSync(resources, { recursive: true });
copyFileSync(join(binDir, 'Quail'), join(contents, 'MacOS', 'Quail'));
chmodSync(join(contents, 'MacOS', 'Quail'), 0o755);
// Written as JSON and converted by plutil, so nested entries (the folder document type) need no XML writer.
writeFileSync(join(contents, 'Info.plist'), JSON.stringify(infoPlist(pkg.version), null, 2));
run('plutil', ['-convert', 'xml1', join(contents, 'Info.plist')]);

step('Drawing the icon (scripts/mac-app-icon.swift)');
const iconset = join(repo, 'dist', 'AppIcon.iconset');
rmSync(iconset, { recursive: true, force: true });
run('swift', [join(repo, 'scripts', 'mac-app-icon.swift'), iconset], { env: swiftEnv });
run('iconutil', ['-c', 'icns', iconset, '-o', join(resources, 'AppIcon.icns')]);
rmSync(iconset, { recursive: true, force: true });

if (bundleNode) {
  step('Staging a self-contained engine (scripts/bundle-helper.mjs)');
  run('node', [join(repo, 'scripts', 'bundle-helper.mjs'), '--node', bundleNode], { cwd: repo });
  const staged = join(repo, 'dist', 'helper');
  // bundle-helper stages the spike's stub as helper.mjs; the real engine takes its place. The .mjs name keeps it ESM
  // without a package.json next to it.
  copyFileSync(join(repo, 'dist', 'desktop-helper.js'), join(staged, 'helper.mjs'));
  cpSync(staged, join(resources, 'helper'), { recursive: true });
} else {
  // A development build runs this checkout's engine with the Node running this script, so it works only on this Mac
  // and only while the checkout and its node_modules stay where they are.
  const manifest = { node: process.execPath, script: join(repo, 'dist', 'desktop-helper.js') };
  writeFileSync(join(resources, 'helper.json'), `${JSON.stringify(manifest, null, 2)}\n`);
}

step('Signing (ad hoc)');
run('codesign', ['--force', '--deep', '--sign', '-', app]);

console.log(`\nBuilt ${app}\nOpen it with: open "${app}"`);

/**
 * The bundle's Info.plist. The identifier is a placeholder until the owner picks one (issue #118). Folders are a
 * document type so a folder dropped on the Dock icon, Open With and `open -a Quail <folder>` reach the app; the rank is
 * Alternate so Quail is offered for folders but never becomes their default app.
 */
function infoPlist(version) {
  return {
    CFBundleName: 'Quail',
    CFBundleDisplayName: 'Quail',
    CFBundleIdentifier: 'dev.quail.Quail',
    CFBundleExecutable: 'Quail',
    CFBundleIconFile: 'AppIcon',
    CFBundlePackageType: 'APPL',
    CFBundleShortVersionString: version,
    CFBundleVersion: version,
    LSMinimumSystemVersion: '14.0',
    NSHighResolutionCapable: true,
    NSPrincipalClass: 'NSApplication',
    CFBundleDocumentTypes: [
      {
        CFBundleTypeName: 'Folder',
        CFBundleTypeRole: 'Viewer',
        LSHandlerRank: 'Alternate',
        LSItemContentTypes: ['public.folder'],
      },
    ],
  };
}

function step(text) {
  console.log(`\n== ${text}`);
}

function run(command, commandArgs, options = {}) {
  execFileSync(command, commandArgs, { stdio: 'inherit', ...options });
}

function fail(text) {
  console.error(text);
  process.exit(1);
}
