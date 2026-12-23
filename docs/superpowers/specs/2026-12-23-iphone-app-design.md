# The iPhone app

Requested and approved by the author on 2026-12-23.

## Intent

The author wants quail on their iPhone as a native Swift app, built and installed from Xcode onto their own phone.
It keeps the interface quail web and Quail.app already have; it is not a redesign. The why, as far as the author has
said: an app on the phone, not a Safari tab. (That is the author's whole brief; everything below it is the lead's
proposal unless marked "author".)

## Goals

- A Swift app in `ios/` that Xcode builds and runs on the author's iPhone and on the simulator.
- It shows quail's existing page, served by the cloud engine at `https://quail.fly`, full screen. (author: "still
  uses the components, not a full redesign")
- Signing in works with a free Apple account. (author: free account, installed from Xcode only)
- The browser client stays one codebase. The app is its third home, after the browser and Quail.app, not a fourth
  front end. PLAN.md's "Three surfaces, not four" stands.

## Non-goals (first version)

- Push notifications to a locked phone (APNs needs the paid program).
- The share sheet, Siri, the Action button, widgets, Live Activities.
- The Mac's engine (Ornith, local folders) from the phone. The server address is a setting, so this can follow.
- TestFlight, the App Store, any distribution.
- A SwiftUI transcript, composer or pages. `macos/` is not reused and its retirement is unchanged.
- iPad layouts, landscape polish, downloads the page offers.

## Anti-goals

- A second copy of the interface inside the app that can fall behind a deploy.
- Any sign-in path that lets someone other than the owner, holding only a link, end up with a session.
- A web view that can be steered to another site while it holds the session cookie.

## Constraints

- **Free Apple account.** No Associated Domains, so no passkeys inside the app's web view: Apple's "Supporting
  passkeys" says a `WKWebView` needs the relying party as an associated domain with the `webcredentials` service, and
  a personal team can't add that capability or Push Notifications. A local test can't check it either (`localhost`
  can't be an associated domain on any team), so Apple's page is the evidence. A personal team's build also stops opening after about a week (commonly reported as 7 days) until Xcode
  installs it again. Reinstalling over the top keeps the app's data, so the sign-in survives.
- **`src/web/**` is security-sensitive** (CLAUDE.md): it fails closed, and a new route there needs tests for every
  refusal.
- **Definition of done** is CLAUDE.md's: `npm run check` green, a test per behaviour, CHANGELOG and README lines,
  committed on `main`. Swift tests are not part of `npm run check`; they run with `swift test` (see "Testing").
- The page's CSP (`default-src 'self'`) and the `/ws` upgrade's Origin check are unchanged.

## Approaches

- **A native shell around the page from quail.fly (picked by the author).** A SwiftUI app whose main view is a
  `WKWebView` on `https://quail.fly`, as Quail.app's windows are a Chromium view on `quail://app`. Every page and
  every later change arrives with a deploy. Swift owns what a page can't: the icon, sign-in, permissions, links out,
  the unreachable screen.
- **The page bundled inside the app.** Starts offline, but the bundle falls behind the server's protocol, and a page
  from another origin can't use the `__Host-` cookie or pass the `/ws` Origin check without weakening both.
- **A full SwiftUI client** on `macos/QuailProtocol`. That package speaks protocol 1.4, far behind the engine. It
  (1.21 on `main`) would be a fourth renderer to keep in step, which is why the SwiftUI Mac app is being retired. Rejected by the
  author ("not a full redesign").

## What the author sees

```
┌──────────────────────────┐   ┌──────────────────────────┐   ┌──────────────────────────┐
│                          │   │ ☰  quail / New chat      │   │                          │
│          🐦              │   │                          │   │          🐦              │
│         Quail            │   │   (quail web's page,     │   │   Can't reach quail      │
│                          │   │    exactly as in Safari, │   │   quail.fly did not      │
│  [ Sign in with Safari ] │   │    edge to edge)         │   │   answer.                │
│                          │   │                          │   │                          │
│  quail.fly               │   │  ┌────────────────────┐  │   │      [ Try again ]       │
│                          │   │  │ Message Quail    ↑ │  │   │  quail.fly               │
└──────────────────────────┘   └──────────────────────────┘   └──────────────────────────┘
   signed out                     signed in                      no connection
```

- **Icon and launch.** The pixel quail on quail's dark ground (`#0f1717`) as the app icon; the launch screen and the
  web view's own background are that colour in dark and the page's light ground in light, so nothing flashes white.
- **Signed in.** The page, full screen, under the status bar and above the home indicator as it already lays itself
  out (`viewport-fit=cover`). No native toolbar, tab bar or navigation bar. The swipe-back gesture is off: the
  page's own drawer and router handle moving around.
- **Signed out.** A native screen: the quail, "Sign in with Safari", and the server's host. The button opens Apple's
  sign-in sheet (see "Signing in").
- **No connection.** When the first load fails, a native screen says so in a sentence, names the host and offers
  "Try again". Once the page is loaded, a dropped socket is the page's business (it already reconnects with backoff).
  If iOS kills the web content process, the app reloads the page.
- **Links.** A link to anywhere but the server opens in Safari; `tel:`, `mailto:` and Apple Maps links open their
  apps. Nothing else leaves the page (see "Navigation rules").
- **Microphone and camera.** When the page asks for the microphone, iOS asks once ("Quail uses the microphone when
  you talk to it") and the app grants it only to the server's own page. The camera string is there for "Take Photo"
  in the attach menu. Whether a mic button shows is still the engine's call: today the cloud engine does not offer
  `voice`, so there is none.
- **No badge and no notifications in the first version** (the lead's recommendation after review; the author was
  first told they would work "while the app is open or just backgrounded"). iOS stops a web view's page within
  seconds of the app leaving the screen, whatever extra time the app asks for, so a notification raised by the page
  would almost never fire and a badge would freeze at the number it had on leaving. Both would also cost a
  permission prompt on the first tap. They come back with push, which needs the paid program and a socket the
  server can reach the phone through.
- **Server address.** In the iOS Settings app under Quail: "Server address", default `https://quail.fly`. The
  signed-out and no-connection screens show the host in use.

## Signing in

A free account can't give the app's web view passkeys, so the passkey is used where it works, in Apple's sign-in
sheet (`ASWebAuthenticationSession`, which is Safari), and the app is handed a session of its own. This is the
standard pattern for native apps (RFC 8252 with PKCE), sized for one user.

1. The app makes a random **verifier** (32 bytes, base64url) and keeps it in memory. Its SHA-256, base64url, is the
   **challenge**.
2. The app opens the sheet at `<server>/app-signin#<challenge>` with the callback scheme `quail-signin`. The scheme
   is given only to the sheet; it is not registered in Info.plist, so a link opened anywhere else can't reach the
   app.
3. The page there (a new view in the browser client, beside `Approve.tsx`) signs the owner in with their passkey if
   Safari isn't already, then shows: "Sign the Quail app on this iPhone in? It will be able to do everything you can
   here." and one button, **Sign in the app**.
4. The button sends `POST /api/app/code {challenge}`. The server requires a passkey session (not a device token)
   and the page's own Origin, and answers with a one-time **code**. The page then goes to
   `quail-signin://done?code=<code>`, which closes the sheet and hands the URL to the app.
5. The app sends `POST /api/app/redeem {code, verifier}` with no cookie. The server checks the code is live and
   unused and that SHA-256(verifier) is the challenge it was issued for, then starts a session for the device
   "iPhone app" and answers `{session, maxAge}`.
6. The app puts that value in the web view's cookie store as `__Host-quail` (Secure, HttpOnly, SameSite=Strict,
   Path=/, host-only) and loads the page.
7. The server slides a session's 30 days in its database but sends the cookie only at sign-in, so the app writes
   the cookie again with a fresh 30 days after each `/auth/me` that says signed in. Used once a month, the app
   stays signed in.

Rules, all failing closed:

- A code lives 60 seconds, is used once (the first redeem that names it spends it, pass or fail), and is kept only
  as a hash, in memory, like device links. A restart cancels it. At most 5 wait at once.
- `/api/app/code` refuses: no passkey session, a device token, a cross-site Origin, a challenge that isn't 43
  base64url characters.
- `/api/app/redeem` is one of the open POSTs (no sign-in yet), so it reads at most the small open body, runs under
  the auth rate limiter (10 a minute per address), and refuses a code or verifier that isn't `SECRET_SHAPE` without
  looking anything up. Every refusal is the same sentence, so it doesn't say which half was wrong.
- The session is recorded under the passkey that approved it, so revoking that passkey signs the app out, and
  "iPhone app" shows under Settings, Devices, where it can be signed out like any other. Today the server can name
  a session's device but not its passkey (`sessionDevice`, `principalOf`), so this needs a lookup added in
  `passkeys.ts`. A session saved before the passkey was recorded has none: `/api/app/code` refuses it and says to
  sign out and in again.
- The auth rate limiter (`overLimit` in `auth.ts`) is private and `handleApi` is given only the origin, so the
  limiter is exported and the address function passed through; nothing about how it counts changes.
- The page at `/app-signin` reads the challenge from the fragment before it signs in: `signedIn()` in `main.tsx`
  goes home and would lose it (`/approve` has the same flaw today; fixing that one is not part of this work).
- Why not extend the device link (`quail remote login`): there the party that *starts* the link receives the token,
  so a stranger who gets the owner to press Approve once would hold a full session. Here the code only ever travels
  to an app on the owner's own phone, and is useless without the verifier that never left it.

**Knowing it is signed out.** Before showing the web view, and each time the app comes to the front, the app asks
`GET /auth/me` with the web view's cookie. A readable "not signed in" clears the cookie and shows the signed-out
screen. A reply it can't read (a proxy's error during a deploy, a captive portal) keeps the cookie and counts as no
answer: the page never loads on it, and a page already showing stays (changed during the build: one such reply would
otherwise have signed the app out for good). If the session ends while the page is open, the page's own signed-out view would offer a passkey button that can't
work; so the browser client gains a tiny bridge (`web/src/iosapp.ts`, shaped like `desktopBridge()`): when
`window.webkit.messageHandlers.quailApp` exists, the signed-out view posts `signedOut` to it instead, and the app
swaps to its native screen. The app treats any message from a frame that isn't the server's main frame as nothing.

## Navigation rules

One pure function decides every navigation, `window.open` and redirect; the web view never opens a second view.

| Target | Result |
|---|---|
| The server's origin (scheme, host and port all equal), main frame | Load in the web view |
| The server's origin, in a subframe (the mockup frame) | Load |
| `about:blank`, `about:srcdoc`, `blob:` of the server's origin, in a subframe | Load |
| Another `http(s)` address, from a finger's tap (a click made by script is not one) | Open in Safari |
| `tel:` (the same digits rule as Quail.app's `linkAction`), `mailto:` | Hand to iOS |
| Anything else: `file:`, `javascript:`, `data:` in the main frame, other schemes, an address that won't parse, a cross-origin move that no tap started | Refuse |

The server address itself must be `https://host[:port]` with no path, or `http://localhost[:port]` for the
simulator (the server takes no IP address as its origin); anything else is refused with a sentence naming the setting. The media
permission is granted only when the asking frame is the main frame, its origin is the server's, and the request is
for the microphone alone.

## Parts

- `ios/QuailKit/` — a Swift package of pure logic with no UIKit: the navigation rule, server-address parsing, the
  verifier and challenge, the redeem request and its reply, the `/auth/me` reply. Declares iOS and macOS so `swift test` runs it on the Mac without a simulator.
- `ios/Quail/` — the app target: `QuailApp` (SwiftUI), the three screens, the `WKWebView` wrapper and its delegates
  (thin: each asks QuailKit), sign-in, the asset catalog, `Info.plist`, the Settings bundle.
- `ios/Quail.xcodeproj` — one target, folder-synchronised groups so adding a file needs no project edit, automatic
  signing with the team left for the author to pick in Xcode (never committed).
- `src/web/api.ts` (or a sibling it calls) — the two routes. `web/src/views/AppSignIn.tsx`, `web/src/iosapp.ts` and
  the router entry for `/app-signin`.

## Testing

- **Server:** vitest for both routes against the existing fakes: the happy path, every refusal above, single use,
  expiry with the moved clock, the rate limit, and that the session carries the approving passkey.
- **Browser client:** vitest for `iosapp.ts` and the `AppSignIn` view's pure parts (the challenge read from the
  fragment, the callback URL it builds).
- **Swift:** Swift Testing in `ios/QuailKit` for every row of the navigation table, address parsing, the PKCE pair
  against the RFC 7636 example, and reply decoding. `npm run ios:test` runs `swift test` there.
- **Tried for real** (the author's phone, listed in PLAN.md as its own unticked step): sign in through the sheet,
  send a message, answer an approval, open a link out, leave the app during a turn and come back.

## Order of work

1. The server routes and the sign-in page (TypeScript, lands on `main` first, deployed before the app needs it).
2. QuailKit, then the app shell on the simulator. First thing tried there: whether the web view keeps a `Secure`
   cookie from `http://localhost:4318` (`npm run web`). If it doesn't, the signed-out, no-connection and navigation
   behaviour is still built on the simulator, and everything signed in is checked on the phone against
   `https://quail.fly`. No debug-only way around sign-in is added.
3. Sign-in in the app.
4. README section, CHANGELOG line, PLAN.md entry: an owner request outside the 1.0 list, marked as the browser
   client's third home.

## Left to the builder

- `WKWebView` in a `UIViewRepresentable`, or iOS 26's SwiftUI `WebView`/`WebPage` if it exposes navigation
  decisions, media-capture decisions and the cookie store. The lead's guess is the former.
- Deployment target (the lead's call: iOS 26, matching `macos/QuailApp`'s macOS 26).
- Generating the icon sizes from the sprite (`npm run icon` already draws `web/icon.svg`).
- Whether redeem replies in JSON and the app sets the cookie (specified above, because the app can show a refusal
  natively), or the web view posts and takes a `Set-Cookie`. Change it only if the cookie store won't take the
  first.
- The bundle id (the lead's call: `fly.quail.app`; a free team may need a different unique one).
