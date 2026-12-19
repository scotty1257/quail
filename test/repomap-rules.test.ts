import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULTS } from '../src/config';
import { createSession, projectFilesBlock } from '../src/modes';
import { prepareRepoIndex } from '../src/repo/repomap';

/** A code-mode project with one ordinary file and one under secrets/, and its project block once the map is built. */
async function promptWith(rules: { deny?: string[]; ask?: string[] }, treeSitter: boolean) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'quail-map-rules-')));
  mkdirSync(join(cwd, 'secrets'));
  writeFileSync(join(cwd, 'secrets', 'keys.ts'), "export function loadLiveKey() { return 'sk-live-123'; }\n");
  writeFileSync(join(cwd, 'app.ts'), 'export function startApp() {}\n');
  const config = { ...structuredClone(DEFAULTS), checkpoints: false };
  const s = createSession({ config, mode: 'code', cwd, model: 'small', rules });
  if (treeSitter) await prepareRepoIndex(cwd, () => ['app.ts', 'secrets/keys.ts']);
  return projectFilesBlock(s).text;
}

describe("code mode's repo map and deny rules", () => {
  it.each([true, false])('leaves out files a deny rule covers (tree-sitter map: %s)', async (treeSitter) => {
    const p = await promptWith({ deny: ['read_file(secrets/**)'] }, treeSitter);
    expect(p).toContain('startApp');
    expect(p).not.toContain('loadLiveKey');
    expect(p).not.toContain('keys.ts');
  });

  it('keeps files an ask rule covers: nobody can be asked while the block is built', async () => {
    const p = await promptWith({ ask: ['read_file(secrets/**)'] }, true);
    expect(p).toContain('loadLiveKey');
  });
});
