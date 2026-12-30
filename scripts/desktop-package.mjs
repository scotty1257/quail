// Packages the desktop app as dist/Quail-darwin-arm64/Quail.app: Electron, the bundles scripts/desktop-build.mjs
// writes, the web client and quail's production dependencies, signed so macOS keeps its permissions across builds.
//
//   npm run desktop:app      builds first (scripts/desktop-build.mjs), then runs this
//
// macOS ties Screen Recording, Accessibility and Automation grants to the app's code signature. An ad-hoc signature
// changes with every build, so macOS forgets the grants; one self-signed certificate made once on this Mac (named
// "Quail Local Signing", see docs/desktop/app.md) gives every build the same signature.

import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { drawMacIcon } from './mac-icon.mjs';
import { productionPackageDirs } from './production-deps.mjs';
import { WORKERS } from './workers.mjs';

/** The keychain identity a build signs with when it exists; docs/desktop/app.md says how to make it. */
export const LOCAL_IDENTITY = 'Quail Local Signing';

/** The app's bundle id. TCC records grants under it, so it must never change between builds. */
export const APP_BUNDLE_ID = 'dev.quail.desktop';

/** The uniform type identifier macOS files Markdown under (John Gruber's, as every Markdown app declares it). */
export const MARKDOWN_TYPE = 'net.daringfireball.markdown';

/** The main process, as the app's package.json names it. */
const MAIN = 'dist/desktop-main.mjs';

/** Where the build draws the app's icon (scripts/mac-icon.mjs) before the packager copies it into the bundle. */
export const APP_ICON = 'dist/Quail.icns';

/**
 * What the app runs from dist/: the main process, the preload, the engine, the sidebar's Liquid Glass add-on, the
 * engine's worker threads, the screen helper's Swift source (the engine compiles it on first use), the Qwen3-TTS
 * voice's Python helper (the engine runs it beside its bundle), what starts an MCP server without the app's
 * permissions (signed with the app's other native code) and the web client. Nothing else from the checkout goes in:
 * not the sources, the tests, macos/, the CLI bundles or the source maps.
 */
const APP_FILES = [
  MAIN,
  'dist/desktop-preload.cjs',
  'dist/desktop-engine.mjs',
  'dist/desktop-glass.node',
  ...WORKERS.map(({ file }) => `dist/${file}`),
  'dist/screen-helper.swift',
  'dist/quail_tts.py',
  'dist/voice/refined.wav',
  'dist/voice/refined.txt',
  'dist/quail-disclaim',
  'dist/web',
];

/** Why Quail wants to see the calendars, as macOS shows it when it asks. */
const CALENDARS_USAGE = 'Quail reads your calendars when you ask what is on, and adds the events you ask for.';

/**
 * The app's Info.plist additions. Reminders, Calendar and Notes go through osascript, so macOS asks for Apple Events in
 * Quail's name and needs a reason to show. The Calendar app also checks that whoever asks it for events may see the
 * owner's calendars, a permission of its own with a reason of its own: the first key is macOS 14's, the second the one
 * before it. The web client records speech for the mic button and Talk, so macOS asks for the
 * microphone and shows NSMicrophoneUsageDescription; without it macOS would end the app at the first recording.
 * Apple's list of usage-description keys (Bundle Resources, "Protected resources") has none for screen capture or
 * Accessibility: macOS asks for those without one. There is no camera or speech-recognition string, because the app
 * uses neither, and withoutElectronUsageStrings removes the ones Electron's own Info.plist carries. Folders are a
 * document type
 * so a folder dropped on the Dock icon, Open With and `open -a Quail <folder>` reach the app's `open-file` handler;
 * the rank is Alternate so Quail is offered for folders but never becomes their default app. Markdown is a document
 * type Quail edits, ranked Default so Launch Services offers it first; `npm run desktop:default-markdown` makes it
 * the default. The Markdown type is imported too, by its usual identifier and extensions, so a Mac that has no app
 * declaring it still files .md under it. The assistant's notifications are alerts, which stay until they are answered:
 * macOS shows the buttons of a notification (Stop, Open) only then.
 */
const INFO = {
  NSUserNotificationAlertStyle: 'alert',
  NSAppleEventsUsageDescription:
    'Quail uses Reminders, Calendar and Notes when you ask it to add a reminder, event or note, or read your reminders and events.',
  NSCalendarsFullAccessUsageDescription: CALENDARS_USAGE,
  NSCalendarsUsageDescription: CALENDARS_USAGE,
  NSMicrophoneUsageDescription:
    'Quail listens when you press the mic button or turn on Talk, and turns your speech into text on your Mac.',
  CFBundleDocumentTypes: [
    {
      CFBundleTypeName: 'Folder',
      CFBundleTypeRole: 'Viewer',
      LSHandlerRank: 'Alternate',
      LSItemContentTypes: ['public.folder'],
    },
    {
      CFBundleTypeName: 'Markdown document',
      CFBundleTypeRole: 'Editor',
      LSHandlerRank: 'Default',
      LSItemContentTypes: [MARKDOWN_TYPE],
    },
  ],
  UTImportedTypeDeclarations: [
    {
      UTTypeIdentifier: MARKDOWN_TYPE,
      UTTypeDescription: 'Markdown document',
      UTTypeConformsTo: ['public.plain-text'],
      UTTypeTagSpecification: {
        'public.filename-extension': ['md', 'markdown', 'mdown', 'mkd'],
        'public.mime-type': ['text/markdown'],
      },
    },
  ],
};

/**
 * The entitlements of the app, its plain helper and the other code it signs: JIT for V8, and the microphone, which the
 * hardened runtime refuses without com.apple.security.device.audio-input. They replace osx-sign's defaults, which also
 * grant the camera, Bluetooth, location, photos, USB and printing the app never uses. Entitlements are enforced only
 * under the hardened runtime, which is off for now (see packagerOptions), so these keep the microphone working when it
 * is turned on.
 */
export const APP_ENTITLEMENTS = ['com.apple.security.cs.allow-jit', 'com.apple.security.device.audio-input'];

/** The Chromium helpers osx-sign gives their own narrower entitlements, left to it. */
const OWN_ENTITLEMENT_HELPERS = ['(GPU).app', '(Renderer).app', '(Plugin).app'];

/**
 * The per-file signing options: no hardened runtime and no timestamp for every file, and APP_ENTITLEMENTS for every
 * file but the GPU, renderer and plugin helpers.
 */
export function signingOptionsFor(file) {
  const options = { hardenedRuntime: false, timestamp: 'none' };
  return OWN_ENTITLEMENT_HELPERS.some((helper) => file.includes(helper))
    ? options
    : { ...options, entitlements: [...APP_ENTITLEMENTS] };
}

/**
 * The options for @electron/packager. The files stay on disk rather than in an asar archive, because programs the
 * engine starts read them by path (swiftc compiles the screen helper's source, node runs TypeScript's language
 * server). `prune` is off because the ignore filter already keeps exactly the production set bundle-helper ships.
 * Signing never validates the identity, since a self-signed certificate is "not trusted" and osx-sign would skip it,
 * and a signing failure stops the build instead of leaving an app macOS would treat as new. No hardened runtime
 * (Apple Events would then need an entitlement) and no timestamp (it needs Apple's server and isn't needed here).
 * With no identity the app is signed ad hoc. The icon is quail's logo, which main draws to APP_ICON first; without
 * one the Dock would show Electron's own.
 */
export function packagerOptions({ repo, out, identity }) {
  const pkg = readJson(join(repo, 'package.json'));
  return {
    dir: repo,
    out,
    name: 'Quail',
    appBundleId: APP_BUNDLE_ID,
    appVersion: pkg.version,
    electronVersion: readJson(join(repo, 'node_modules', 'electron', 'package.json')).version,
    platform: 'darwin',
    arch: 'arm64',
    icon: join(repo, APP_ICON),
    asar: false,
    prune: false,
    overwrite: true,
    ignore: ignoredPath(repo),
    afterCopy: [withoutElectronUsageStrings, withExecutableSpawnHelper],
    sanitizePackageJson: [appPackageJson],
    extendInfo: INFO,
    osxSign: {
      identity: identity ?? '-',
      identityValidation: false,
      continueOnError: false,
      optionsForFile: signingOptionsFor,
    },
  };
}

/**
 * A packager hook that removes every usage-description string from the unzipped Electron.app's Info.plist (Electron
 * ships generic ones for the camera, the microphone, Bluetooth and audio capture), so the app asks only for what
 * INFO names. It runs after the app's files are copied, with `buildPath` the app folder in Contents/Resources, and
 * before the packager reads the Info.plist to add INFO. plutil keeps the file's format.
 */
export function withoutElectronUsageStrings({ buildPath }) {
  const plist = join(buildPath, '..', '..', 'Info.plist');
  const keys = Object.keys(
    JSON.parse(execFileSync('plutil', ['-convert', 'json', '-o', '-', plist], { encoding: 'utf8' })),
  );
  for (const key of keys.filter((k) => k.endsWith('UsageDescription'))) execFileSync('plutil', ['-remove', key, plist]);
}

/** Where node-pty's helper sits inside the app folder: the macOS arm64 prebuild is the only one the app ships. */
const SPAWN_HELPER = join('node_modules', 'node-pty', 'prebuilds', 'darwin-arm64', 'spawn-helper');

/**
 * A packager hook that makes node-pty's spawn-helper executable in the copied app. The npm package ships it without
 * its execute bit and every terminal would fail to start; scripts/desktop-build.mjs sets it in the checkout too, and
 * this makes sure the copy that gets signed has it. An app folder without node-pty is left as it is.
 */
export function withExecutableSpawnHelper({ buildPath }) {
  const helper = join(buildPath, SPAWN_HELPER);
  if (existsSync(helper)) chmodSync(helper, 0o755);
}

/**
 * The package.json inside the app: what Electron and the engine read at run time (the main script, the version, the
 * module type) and the dependencies, without the scripts and devDependencies.
 */
export function appPackageJson(pkg) {
  return {
    name: pkg.name,
    productName: 'Quail',
    version: pkg.version,
    type: pkg.type,
    main: MAIN,
    dependencies: pkg.dependencies ?? {},
  };
}

/**
 * The parts of node-pty the app never runs: the other platforms' prebuilds (about 60 MB of Windows binaries) and the
 * C++ sources and Windows dependencies it would build from. Its lib/ and the darwin-arm64 prebuild are kept.
 */
const NODE_PTY_UNUSED =
  /^\/node_modules\/node-pty\/(prebuilds\/(?!darwin-arm64(\/|$))|deps(\/|$)|third_party(\/|$)|src(\/|$))/;

/**
 * The packager's ignore filter. It is given each path under the repo as `/dist/web/index.html` (the repo itself as
 * '') and says true to leave it out. A path is kept when it is package.json, one of APP_FILES or a production
 * package (scripts/production-deps.mjs), inside one, or a folder on the way to one. A source map never is, even inside
 * dist/web: the web client's (about 8 MB) carries quail's sources. Nor is what NODE_PTY_UNUSED names.
 */
function ignoredPath(repo) {
  const root = repo.replace(/\/$/, '');
  const kept = [
    '/package.json',
    ...APP_FILES.map((file) => `/${file}`),
    ...productionPackageDirs(root).map((dir) => `/${relative(root, dir)}`),
  ];
  const inKept = (path) => kept.some((k) => path === k || path.startsWith(`${k}/`) || k.startsWith(`${path}/`));
  return (path) => path !== '' && (path.endsWith('.map') || NODE_PTY_UNUSED.test(path) || !inKept(path));
}

/**
 * The identity to sign with: LOCAL_IDENTITY when `security find-identity -p codesigning` lists it, else undefined.
 * The list is read without -v, which would hide a self-signed certificate macOS doesn't trust; codesign can still
 * sign with one, and the signature stays the same from build to build.
 */
export function signingIdentity(listing) {
  return listing.includes(`"${LOCAL_IDENTITY}"`) ? LOCAL_IDENTITY : undefined;
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function keychainIdentities() {
  try {
    return execFileSync('security', ['find-identity', '-p', 'codesigning'], { encoding: 'utf8' });
  } catch {
    return '';
  }
}

async function main() {
  const repo = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
  if (!existsSync(join(repo, MAIN))) {
    console.error(`There is no ${MAIN}. Build the app with npm run desktop:app, which builds it first.`);
    process.exit(1);
  }
  const identity = signingIdentity(keychainIdentities());
  if (!identity) {
    console.warn(
      `Signing Quail.app ad hoc: your keychain has no "${LOCAL_IDENTITY}" certificate, so macOS will forget Quail's ` +
        'Screen Recording, Accessibility, Reminders and Calendar permissions every time you rebuild. Make the certificate once ' +
        '(docs/desktop/app.md, "The signing certificate"), then run npm run desktop:app again.',
    );
  }

  drawMacIcon(repo, join(repo, APP_ICON));

  // The packager refuses an output folder that holds the app's own files, so it writes beside them and the result
  // is moved into place. A rename keeps the signature intact.
  const staging = join(repo, 'dist', '.package');
  const target = join(repo, 'dist', 'Quail-darwin-arm64');
  rmSync(staging, { recursive: true, force: true });
  const { packager } = await import('@electron/packager');
  const [built] = await packager(packagerOptions({ repo, out: staging, identity }));
  rmSync(target, { recursive: true, force: true });
  renameSync(built, target);
  rmSync(staging, { recursive: true, force: true });

  const app = join(target, 'Quail.app');
  console.log(`\nBuilt ${relative(repo, app)}, signed ${identity ? `with "${identity}"` : 'ad hoc'}.`);
  console.log(`Open it with: open ${relative(repo, app)}`);
  console.log('Check it headless with: node scripts/desktop-smoke.mjs');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
