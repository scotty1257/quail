/*
 * Sets the stored theme before the page first paints, so a reader who chose Light on a dark device (or Dark on a
 * light one) never sees the other flash by. index.html loads this as an ordinary script in <head>, which runs before
 * anything is drawn; app.js is a module and runs too late. It is a file, not an inline script, because the page's
 * policy allows scripts only from its own origin.
 *
 * It must agree with readTheme, systemTheme and applyTheme in web/src/theme.ts: test/web-theme.test.ts runs both
 * over every case. With no stored choice it leaves <html> alone and the stylesheet follows the device.
 */
(() => {
  let stored = null;
  try {
    stored = localStorage.getItem('quail.theme');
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
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', dark ? '#1a1815' : '#e8e5e0');
})();
