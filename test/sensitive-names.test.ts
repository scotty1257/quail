import { mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { writeAskReason } from '../src/tools/fs';
import { runsLaterReason, secretPathReason } from '../src/tools/sensitive';

describe('names that run later or hold secrets', () => {
  it('launch agents and daemons, ~/.gitconfig and ~/.config/git run later', () => {
    for (const rel of [
      'Library/LaunchAgents/x.plist',
      'library/launchdaemons/x.plist',
      '.gitconfig',
      '.config/git/config',
      '.config/git/hooks/pre-commit',
    ])
      expect(runsLaterReason(rel), rel).toBeDefined();
    expect(runsLaterReason('src/library/agents.ts')).toBeUndefined();
    expect(runsLaterReason('.config/gitlab.yml')).toBeUndefined();
  });

  it('a long s or another case does not get past the names', () => {
    expect(runsLaterReason('.huſky/pre-commit')).toBeDefined();
    expect(runsLaterReason('.GIT/hooks/x')).toBeDefined();
    expect(runsLaterReason('.quaiL/settings.json')).toBeDefined();
    const home = realpathSync(homedir());
    mkdirSync(join(home, '.ssh'), { recursive: true });
    expect(secretPathReason(join(home, '.ſsh', 'id_rsa'), home)).toBeDefined();
  });

  it('write_file asks about a launch agent in the home folder', () => {
    const home = realpathSync(homedir());
    expect(writeAskReason(home, join(home, 'Library', 'LaunchAgents', 'x.plist'))).toMatch(/launch/i);
  });
});
