// The production dependency tree of this checkout, shared by the builds that ship quail's engine with its packages:
// scripts/bundle-helper.mjs (the Swift app's self-contained helper) and scripts/desktop-package.mjs (Quail.app).

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * The package directories a production install needs: the dependencies and optionalDependencies of the root and,
 * transitively, of each package found, each resolved the way Node resolves it (up through the node_modules folders).
 * devDependencies are never followed. This replaces `npm ls --omit=dev`, which in this checkout marks most transitive
 * production packages as "extraneous" and still lists dev-only tools such as @biomejs/cli-darwin-arm64.
 */
export function productionPackageDirs(repo) {
  const root = repo.replace(/\/$/, '');
  const found = new Set();
  const pending = [root];
  while (pending.length > 0) {
    const packageDir = pending.pop();
    for (const name of runtimeDependencyNames(packageDir)) {
      const dir = resolvePackageDir(name, packageDir, root);
      if (!dir) {
        if (isOptional(packageDir, name)) continue;
        throw new Error(`cannot resolve ${name} needed by ${packageDir}`);
      }
      if (found.has(dir)) continue;
      found.add(dir);
      pending.push(dir);
    }
  }
  return [...found];
}

function readPackageJson(dir) {
  return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
}

function runtimeDependencyNames(dir) {
  const pkg = readPackageJson(dir);
  return [...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.optionalDependencies ?? {})];
}

function isOptional(dir, name) {
  return Object.hasOwn(readPackageJson(dir).optionalDependencies ?? {}, name);
}

/**
 * The folder `name` resolves to from `fromDir`, searching each node_modules up to the repo root. It stops there: a
 * node_modules in a folder above the checkout isn't part of this install, and copying it would land outside the bundle.
 */
function resolvePackageDir(name, fromDir, root) {
  let dir = fromDir;
  for (;;) {
    const candidate = join(dir, 'node_modules', name);
    if (existsSync(join(candidate, 'package.json'))) return candidate;
    const parent = dirname(dir);
    if (dir === root || parent === dir) return undefined;
    dir = parent;
  }
}
