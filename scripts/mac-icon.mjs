// Draws Quail's Mac app icon as an .icns: scripts/mac-app-icon.swift draws the logo from the favicon into an
// .iconset, and iconutil packs it. The Electron app (scripts/desktop-package.mjs) and the SwiftUI app
// (scripts/build-mac-app.mjs) both take their icon from here.

import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The file the icon is drawn from: the favicon, whose paths are the logo's (test/web-logo.test.ts keeps it in step
 * with web/src/logo.ts), so the Dock and the browser tab show the same mark.
 */
export const ICON_SOURCE = join('web', 'icon.svg');

/**
 * Writes the icon to `out`, an .icns path, drawing it in a scratch .iconset beside it. `env` is swift's environment:
 * the SwiftUI build passes the one that points at Xcode's toolchain.
 */
export function drawMacIcon(repo, out, env = process.env) {
  const iconset = `${out.replace(/\.icns$/, '')}.iconset`;
  rmSync(iconset, { recursive: true, force: true });
  try {
    execFileSync('swift', [join(repo, 'scripts', 'mac-app-icon.swift'), join(repo, ICON_SOURCE), iconset], {
      stdio: 'inherit',
      env,
    });
    execFileSync('iconutil', ['-c', 'icns', iconset, '-o', out], { stdio: 'inherit' });
  } finally {
    rmSync(iconset, { recursive: true, force: true });
  }
}
