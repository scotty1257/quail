import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const readme = () => readFileSync('README.md', 'utf8');
/** The text of one `## ` section of the README, up to the next `## ` heading. */
const section = (title: string) =>
  readme()
    .split(/^## /m)
    .find((s) => s.startsWith(title)) ?? '';

describe('README tells the truth', () => {
  it('install starts from a clone, says macOS only, and makes clear there is no public release', () => {
    const install = section('Install');
    expect(install).toContain('git clone https://github.com/scotty1257/quail.git');
    expect(install).toMatch(/macOS/);
    expect(install).toMatch(/not published|no public release/i);
    expect(install).toContain('quail doctor');
    expect(readme()).not.toMatch(/npm (install|i) -g quail/);
  });

  it('the desktop app section says it is a personal build, how to build it and how it keeps its permissions', () => {
    const app = section('Desktop app');
    expect(app).toMatch(/personal build/i);
    expect(app).toMatch(/never notarised or distributed/i);
    expect(app).toContain('npm run desktop:app');
    expect(app).toContain('Quail Local Signing');
  });
});
