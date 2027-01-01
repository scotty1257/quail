/*
 * Sets the stored scheme, and the theme chosen for it, before the page first paints, so a reader who chose Light on a
 * dark device (or a theme other than Fjord) never sees the other flash by. index.html loads this as an ordinary script
 * in <head>, which runs before anything is drawn; app.js is a module and runs too late. It is a file, not an inline
 * script, because the page's policy allows scripts only from its own origin.
 *
 * It must agree with readTheme, readPair, systemTheme and applyTheme in web/src/theme.ts: test/web-theme.test.ts runs
 * both over every case. With nothing stored it leaves <html> alone and the stylesheet follows the device, in Fjord.
 */
(() => {
  // Each theme's page colour (src/art/pagethemes.ts), for the browser's chrome. A name not here is Fjord.
  const pages = {
    light: {
      fjord: '#dde6e6',
      'github-light': '#ffffff',
      'one-light': '#fafafa',
      'ayu-light': '#f8f9fa',
      'catppuccin-latte': '#eff1f5',
      'solarized-light': '#fdf6e3',
      'gruvbox-light': '#fbf1c7',
      'rose-pine-dawn': '#faf4ed',
      'everforest-light': '#fdf6e3',
    },
    dark: {
      fjord: '#0f1717',
      'github-dark': '#0d1117',
      'everforest-dark': '#2d353b',
      'one-dark': '#282c34',
      'catppuccin-mocha': '#1e1e2e',
      dracula: '#282a36',
      nord: '#2e3440',
      'tokyo-night': '#1a1b26',
      'gruvbox-dark': '#282828',
    },
  };
  let stored = null;
  const names = { light: null, dark: null };
  try {
    stored = localStorage.getItem('quail.theme');
    names.light = localStorage.getItem('quail.theme.light');
    names.dark = localStorage.getItem('quail.theme.dark');
  } catch {
    // Blocked storage means no stored choice.
  }
  const chosen = stored === 'light' || stored === 'dark' ? stored : null;
  let dark = true;
  try {
    dark = chosen
      ? chosen === 'dark'
      : typeof matchMedia !== 'function' || matchMedia('(prefers-color-scheme: dark)').matches;
  } catch {
    // An unreadable preference draws dark, as theme.ts does.
  }
  if (chosen) document.documentElement.dataset.theme = chosen;
  else delete document.documentElement.dataset.theme;
  const scheme = dark ? 'dark' : 'light';
  const name = Object.hasOwn(pages[scheme], names[scheme]) ? names[scheme] : 'fjord';
  if (name === 'fjord') delete document.documentElement.dataset.palette;
  else document.documentElement.dataset.palette = name;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', pages[scheme][name]);
})();
