# Web pages in a browser

On the Mac, the model has a `browser` tool for using web pages in a window of its own: it opens a page, clicks, types,
presses keys, scrolls, goes back, reads the page's errors and takes a picture. Ask "open localhost:3000 and try the
sign-up form", or "find the opening hours on their site". Chat mode has the tool, and code mode finds it when it needs
it; `quail web` doesn't have it.

It uses Google Chrome, or Chromium, Brave or Edge, with a profile of its own, never your usual one. You can use the
window too. Only one quail can have it open at a time.

## What it asks

- **Once per site.** The first click or typing on a site asks, in auto mode too, and so does opening a server on your
  Mac (`localhost:3000`). One yes covers that exact site, or that port, until the conversation is closed. It is never
  saved.
- **Opening a public page** asks only where network calls ask.
- **After a secret.** Once the conversation has read a secret, each opening, click, typing and scroll asks.

## Where you may be signed in

You sign in by hand in the window, and it stays signed in for the next time. quail treats what such a site shows as
private:

- **Which sites count.** One where you typed something, clicked in a page that shows a field for a password, a user
  name, a code or a passkey, or clicked a button that says so ("Sign in", "Use a passkey", "Continue with Google"); also the sites this leads to and hosts that share its cookies. Closing a cookie banner,
  ticking a captcha or using a search box doesn't count, and neither do servers on your Mac.
- **What changes.** Going on in that site asks nothing. Any further site asks once, and commands and other network tools
  ask as they do after a secret. A link, form or redirect to a further site is stopped, and quail is told the address so
  that it can ask. Where you go yourself is up to you.
- **Pictures** of such pages never go to a hosted model.

## What it never does

It never fills in passwords, card numbers or one-time codes, chooses files, downloads, grants a page permissions, opens
addresses in your local network, or lets a page from the internet lead to a server on your Mac.

## Limits

- An app's own service worker doesn't run in this browser, so an app that needs one may behave differently.
- Some sign-ins aren't noticed: a QR code or a question you answer on your phone, a passkey from Chrome's menu, the
  browser's own name-and-password question, or a button whose words don't say that it signs you in. Click or type
  something in the page's sign-in form when it matters. A search box that doesn't say it is one counts as
  typing.
- It can't click in a sandboxed frame that names no site.
- Just after a window or part of a page came up, or with the back button right after quail did something, your own trip
  can be stopped. Try again a moment later.
- A card's expiry date in a menu, and text that a page hides by moving or clipping it, can still be read.
- Now and then a picture is refused because the page changed while it was taken. The model can take another.

For Lighthouse and performance traces, use an MCP server that drives a browser.
