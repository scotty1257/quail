import { describe, expect, it } from 'vitest';
import { browserTools, isUiPath, tryItMessage } from '../src/agent/finishnudges';

describe('isUiPath', () => {
  it('counts files that make up a UI', () => {
    for (const p of [
      'src/App.tsx',
      'components/Button.JSX',
      'public/index.html',
      'page.htm',
      'styles/site.css',
      'a.scss',
      'a.sass',
      'a.less',
      'src/App.vue',
      'src/routes/+page.svelte',
      'src/pages/index.astro',
      'Sources/App/ContentView.swift',
      'Base.lproj/Main.storyboard',
      'MainMenu.xib',
      'MainWindow.xaml',
      'Views/MainView.axaml',
      'Pages/Index.razor',
      'Views/Home.cshtml',
    ])
      expect(isUiPath(p), p).toBe(true);
  });

  it('leaves out code, docs and data that are not UI', () => {
    for (const p of ['src/agent/session.ts', 'main.py', 'README.md', 'package.json', 'Makefile', 'tsx', 'a.html.bak'])
      expect(isUiPath(p), p).toBe(false);
  });

  it('leaves out tests, even with a UI extension', () => {
    for (const p of [
      'src/App.test.tsx',
      'src/Button.spec.jsx',
      'src/__tests__/App.tsx',
      'test/fixture.html',
      'packages/ui/tests/page.html',
      'Tests/AppTests/ViewTests.swift',
    ])
      expect(isUiPath(p), p).toBe(false);
  });

  it('expects a project-relative path: a tests folder above the project would read as a test folder', () => {
    expect(isUiPath('src/App.tsx')).toBe(true);
    expect(isUiPath('/tmp/tests/app/src/App.tsx')).toBe(false);
  });

  it('does not mistake a folder whose name merely contains "test" for a test folder', () => {
    expect(isUiPath('src/contest/Entry.tsx')).toBe(true);
    expect(isUiPath('latest/index.html')).toBe(true);
  });
});

describe('browserTools', () => {
  it('picks the tools that look like browser tools, sorted', () => {
    expect(
      browserTools([
        'read_file',
        'playwright_browser_snapshot',
        'playwright_browser_navigate',
        'puppeteer_click',
        'jobs',
      ]),
    ).toEqual(['playwright_browser_navigate', 'playwright_browser_snapshot', 'puppeteer_click']);
    expect(browserTools(['read_file', 'screen'])).toEqual([]);
  });

  it('keeps a long browser tool list to the few the steps need', () => {
    const names = [
      'pw_browser_click',
      'pw_browser_close',
      'pw_browser_console_messages',
      'pw_browser_drag',
      'pw_browser_evaluate',
      'pw_browser_hover',
      'pw_browser_navigate',
      'pw_browser_snapshot',
      'pw_browser_take_screenshot',
      'pw_browser_type',
      'pw_browser_tabs',
    ];
    expect(browserTools(names)).toEqual([
      'pw_browser_click',
      'pw_browser_navigate',
      'pw_browser_snapshot',
      'pw_browser_take_screenshot',
      'pw_browser_type',
    ]);
  });
});

describe('tryItMessage', () => {
  it('starts with its tag', () => {
    const m = tryItMessage({ screen: true, browser: [] });
    expect(m).toMatch(/^\[try it\] You changed UI files\./);
  });

  it('names the screen tool when only it is available', () => {
    const m = tryItMessage({ screen: true, browser: [] });
    expect(m).toContain('run_command with background=true');
    expect(m).toContain('For a Mac app use screen');
    expect(m).not.toContain('curl');
    expect(m).not.toMatch(/snapshot/);
  });

  it('names the browser tools when only they are available', () => {
    const m = tryItMessage({ screen: false, browser: ['pw_browser_navigate', 'pw_browser_snapshot'] });
    expect(m).toContain('Open it with pw_browser_navigate, pw_browser_snapshot');
    expect(m).not.toContain('screen');
    expect(m).not.toContain('curl');
  });

  it('uses quail’s own browser tool, also beside an MCP server’s and the screen tool', () => {
    const m = tryItMessage({ screen: true, browser: ['browser', 'pw_browser_navigate'] });
    expect(m).toContain('Open its address with browser');
    expect(m).toContain('read console for errors');
    expect(m).toContain('For a Mac app use screen');
    expect(m).not.toContain('pw_browser');
    expect(m).not.toContain('curl');
  });

  it('falls back to the command line when neither is available', () => {
    const m = tryItMessage({ screen: false, browser: [] });
    expect(m).toContain('curl');
    expect(m).not.toContain('screen');
    expect(m).not.toMatch(/snapshot/);
  });

  it('is the same text for the same tools, in any order', () => {
    expect(tryItMessage({ screen: true, browser: ['b_browser_snapshot', 'a_browser_navigate'] })).toBe(
      tryItMessage({ screen: true, browser: ['a_browser_navigate', 'b_browser_snapshot'] }),
    );
  });

  it('is short numbered steps, one per line', () => {
    const lines = tryItMessage({ screen: true, browser: ['pw_browser_navigate'] }).split('\n');
    expect(lines.slice(1).every((l) => /^\d\. /.test(l))).toBe(true);
    expect(lines.length).toBeLessThanOrEqual(6);
  });
});
