# The iPhone App Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Swift app in `ios/` that shows quail web's page from the cloud engine full screen on the author's iPhone, signed in through Apple's sign-in sheet.

**Architecture:** The app is a SwiftUI shell around one `WKWebView` on the server's origin; every rule it applies (which navigations load, who gets the microphone, what a sign-in reply means) is a pure function in the `QuailKit` Swift package. Because a free Apple account can't give a web view passkeys, the owner signs in with their passkey in `ASWebAuthenticationSession` and the server hands the app a session of its own through a one-time code bound to a PKCE verifier.

**Tech Stack:** TypeScript on Node (`src/web`, vitest), React with Astryx (`web/`), Swift 6.2 with SwiftUI, WebKit, AuthenticationServices, CryptoKit and Swift Testing. No new dependency in any of them.

**Spec:** `docs/superpowers/specs/2026-12-23-iphone-app-design.md`

## Global Constraints

- CLAUDE.md's definition of done applies to every task: `npm run check` green, a test per behaviour, Conventional Commits with a scope. Implementers work in a worktree (`git merge --ff-only main`, link `node_modules`), commit on their branch and leave CHANGELOG.md, README.md, PLAN.md and package.json to the lead.
- `src/web/**` fails closed: an unreadable cookie, origin, code or verifier is a refusal, never a default.
- User-facing text is plain English in sentence case and says what to do next.
- Server origin: `https://quail.fly` by default. The page's CSP and the `/ws` Origin check are not changed.
- Callback scheme `quail-signin`, callback URL `quail-signin://done?code=<code>`. Never registered in Info.plist.
- Device name of the app's session: `iPhone app`. Cookie: `__Host-quail`, Secure, HttpOnly, SameSite=Strict, Path=/, host-only.
- A code lives 60 seconds, is single use (the first redeem that names it spends it, pass or fail), is stored only as a hash in memory, and at most 5 wait at once.
- A challenge is exactly 43 base64url characters: `/^[\w-]{43}$/`. Codes and verifiers match `SECRET_SHAPE` (`/^[\w-]{20,100}$/`).
- PKCE test vector (RFC 7636 appendix B), used on both sides: verifier `dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk`, challenge `E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM`.
- iOS deployment target 26.0, iPhone only, portrait only. Bundle id `fly.quail.app`. The signing team is never committed.
- No badge, no notifications, no `Notification` shim, no debug-only way around sign-in.
- Swift tests run with `swift test --package-path ios/QuailKit` on the Mac; they are not part of `npm run check`.

## Review Focus

1. **The owner closes the sign-in sheet without finishing.** Expected: back on the signed-out screen with no error text. Pinned in Task 3 (`nextScreen`) and Task 5.
2. **The server address in Settings has a trailing slash, spaces around it or an upper-case host.** Expected: it is tidied and used, not refused. Pinned in Task 3.
3. **The session ends (revoked, expired) while the page is on screen and the app comes back to the front.** Expected: the signed-out screen replaces the page; the stale page is not left visible. Pinned in Task 3 (`nextScreen`).
4. **A tap on "Sign in the app" twice, or a slow network.** Expected: one code is asked for; the button is disabled while it waits. Pinned in Task 2.
5. **A redeem or `/auth/me` reply that is a 200 with the wrong shape** (a captive portal's HTML, an empty body). Expected: treated as a refusal / signed out, never as signed in. Pinned in Task 3.

## File structure

| File | Responsibility |
|---|---|
| `src/web/applink.ts` (new) | The two app sign-in routes and their in-memory code table |
| `src/web/api.ts` | Routes `/api/app/code` and `/api/app/redeem` to `applink.ts`; `ApiOptions.overLimit` |
| `src/web/auth.ts` | Exports the rate limiter for a request |
| `src/web/passkeys.ts` | `sessionPasskey`: the passkey a live session was signed in with |
| `src/web/server.ts` | Passes the limiter to `handleApi` |
| `web/src/appsignin.ts` (new) | Pure parts of the sign-in page: the challenge, the callback URL, the request |
| `web/src/views/AppSignIn.tsx` (new) | The page the sheet shows |
| `web/src/iosapp.ts` (new) | The bridge to the app, shaped like `desktopBridge()` |
| `web/src/router.ts`, `web/src/main.tsx` | The `app-signin` route; keeping the challenge across passkey sign-in; telling the app it is signed out |
| `ios/QuailKit/` (new) | Pure Swift: address, navigation rule, capture rule, PKCE, replies, cookie, screen reducer |
| `ios/Quail/` (new) | The app: screens, the web view and its delegates, the sheet, the cookie store |
| `ios/Quail.xcodeproj`, `ios/Config/` (new) | One target, synchronised folders, signing from an untracked xcconfig |
| `scripts/ios-icon.mjs` (new) | Draws the 1024 px app icon from the sprite |

Tasks 1, 2 and 3 touch disjoint files and run in parallel. Tasks 4 and 5 follow Task 3, one after the other. Task 6 is the lead's.

---

### Task 1: The server's app sign-in routes

**Files:**
- Create: `src/web/applink.ts`, `test/web-applink.test.ts`
- Modify: `src/web/api.ts`, `src/web/auth.ts`, `src/web/passkeys.ts`, `src/web/server.ts`

**Interfaces:**
- Consumes: `passkeyPrincipal`, `cookieValue`, `COOKIE`, `SECRET_SHAPE` (`auth.ts`); `startSession`, `passkeyById`, `hashSecret`, `newSecret`, `SESSION_DAYS` (`passkeys.ts`).
- Produces:
  - `POST /api/app/code` body `{challenge}` → `200 {code}`.
  - `POST /api/app/redeem` body `{code, verifier}` → `200 {session, maxAge}` (`maxAge` = `SESSION_DAYS * 86400`).
  - `passkeys.ts`: `export function sessionPasskey(id: string, now: number): string | undefined` — the passkey id of a live session, undefined when the session is unknown, expired or has no recorded passkey.
  - `auth.ts`: `export function overLimitFor(req: IncomingMessage, o: AuthOptions): boolean` — counts the request against its address with the existing limiter.
  - `api.ts`: `ApiOptions.overLimit?: (req: IncomingMessage) => boolean`.
  - `applink.ts`: `export const APP_DEVICE = 'iPhone app'`, `export function issueAppCode(req, res, o: Pick<ApiOptions, 'now'>, body, now): true`, `export function redeemAppCode(res, body, now): true`, `export function forgetAppCodes(): void` (tests reset the table).

- [ ] **Step 1: Write the failing tests** in `test/web-applink.test.ts`. Set up as `test/web-auth.test.ts` does (temp `QUAIL_DATA_DIR` and `QUAIL_DB`, moved clock, `addressOf` from an `x-test-address` header), serving `handleApi(req, res, { origin: ORIGIN, now, overLimit: (r) => overLimitFor(r, opts) })`. A helper `signedInCookie()` saves a passkey row with `savePasskey` and returns `startSession('Mac', clock, passkeyId)`. Use the RFC 7636 vector. One `it` per line:

```ts
// code
'a passkey session gets a code'                    // 200, body.code matches SECRET_SHAPE
'no cookie gets no code'                           // 401
'a device token gets no code'                      // Bearer from issueDeviceToken → 401
'another site gets no code'                        // Origin: https://evil.example → 403
'a challenge that is not 43 base64url characters is refused'  // '', 42 chars, 44 chars, 'a b' → 400
'a session with no recorded passkey is refused'    // startSession('Mac', clock) → 409, error names signing out and in again
'a sixth waiting code is refused'                  // five 200s then 429
// redeem
'the verifier redeems the code for an iPhone app session'
  // 200; body.maxAge === 30 * 86400; a request with Cookie __Host-quail=<body.session> gives
  // principalOf → { device: 'iPhone app', via: 'passkey' }; sessionPasskey(body.session, clock) === passkeyId
'a wrong verifier is refused and spends the code'  // 401, then the right verifier → 401
'a code redeems once'                              // 200 then 401
'a code older than 60 seconds is refused'          // clock += 60_001 → 401
'a code whose passkey was removed is refused'      // delete the passkey row, then redeem → 401
'a code or verifier of the wrong shape is refused' // 'short', 101 chars, a number → 401
'every redeem refusal says the same thing'         // the 401 bodies above are deep-equal
'the eleventh redeem in a minute from one address is refused'  // 429
'redeem is refused when the server passes no limiter'          // handleApi without overLimit → 401
'a redeem body over 1024 bytes is refused unread'  // 400
```

- [ ] **Step 2: Run them and see them fail**

Run: `npx vitest run test/web-applink.test.ts`
Expected: FAIL, `Cannot find module '../src/web/applink'`.

- [ ] **Step 3: Implement.**
  - `passkeys.ts`: `sessionPasskey` reads `passkey, expires` from `web_sessions` by `hashSecret(id)`; it does not slide the expiry.
  - `auth.ts`: `overLimitFor(req, o)` is `overLimit(o, addressOf(req, o))`.
  - `applink.ts`: constants `APP_CODE_MS = 60_000`, `MAX_PENDING_APP_CODES = 5`; a `Map<string, { challenge: string; passkey: string; expires: number }>` keyed by `hashSecret(code)`, pruned of expired entries on each issue. `issueAppCode` re-checks `passkeyPrincipal`, reads the cookie's `sessionPasskey`, and answers 409 `{ error: 'Sign out and sign in again with your passkey, then try once more.' }` when there is none. `redeemAppCode` checks both shapes first, deletes the entry before judging it, compares `createHash('sha256').update(verifier).digest('base64url')` to the challenge with `timingSafeEqual`, checks `passkeyById(entry.passkey)`, then `startSession(APP_DEVICE, now, entry.passkey)`. Every redeem refusal is 401 `{ error: 'That sign-in code did not work. Start again from the Quail app.' }`.
  - `api.ts`: add `/api/app/redeem` to `OPEN_POSTS`; in `route`, before the principal re-check, answer it: no `o.overLimit` → the 401 above; `o.overLimit(req)` → 429 `{ error: 'Too many sign-in attempts. Wait a minute and try again.' }`; else `redeemAppCode`. Add `case 'POST /api/app/code'` beside the device routes, refusing a non-passkey principal with 401 `{ error: 'Sign in with your passkey to sign the app in.' }`.
  - `server.ts`: `handleApi(req, res, { origin: auth.origin, overLimit: (r) => overLimitFor(r, auth) })`.
  - A doc comment on each export says why (the PKCE binding; why redeem is open; why the entry is deleted before it is judged).

- [ ] **Step 4: Run the tests, then the whole check**

Run: `npx vitest run test/web-applink.test.ts test/web-auth.test.ts test/web-server.test.ts test/memory-sync.test.ts && npm run check`
Expected: PASS, check green.

- [ ] **Step 5: Commit**

```bash
git add src/web/applink.ts src/web/api.ts src/web/auth.ts src/web/passkeys.ts src/web/server.ts test/web-applink.test.ts
git commit -m "feat(web): the server can sign the iPhone app in with a one-time code"
```
Body: why a code bound to a verifier and not a device link (the spec's "Signing in", last rule).

---

### Task 2: The sign-in page and the app bridge in the browser client

**Files:**
- Create: `web/src/appsignin.ts`, `web/src/views/AppSignIn.tsx`, `web/src/iosapp.ts`, `test/web-appsignin.test.ts`, `test/web-iosapp.test.ts`
- Modify: `web/src/router.ts`, `web/src/main.tsx`, and the existing router test (find it with `grep -l parseRoute test/`)

**Interfaces:**
- Consumes: `POST /api/app/code {challenge}` → `{code}` or `{error}` (Task 1; fake it with a `fetchFn`).
- Produces:
  - `router.ts`: `Route` gains `{ page: 'app-signin' }`, in `PAGES` and `WEB_ONLY`; its path is `/app-signin`.
  - `appsignin.ts`: `challengeFrom(hash: string): string | undefined`, `callbackUrl(code: string): string`, `requestAppCode(challenge: string, fetchFn?: typeof fetch): Promise<string>`.
  - `iosapp.ts`: `interface AppBridge { postMessage(message: { kind: 'signedOut' }): void }`, `appBridge(): AppBridge | undefined` (reads `globalThis.webkit?.messageHandlers?.quailApp`), `tellAppSignedOut(bridge: AppBridge | undefined): boolean`.
  - The app (Task 4) registers the message handler named `quailApp` and receives `{ kind: 'signedOut' }`.

- [ ] **Step 1: Write the failing tests.**

```ts
// test/web-appsignin.test.ts
expect(challengeFrom('#E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM')).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
for (const bad of ['', '#', '#short', `#${'a'.repeat(44)}`, '#has space'.padEnd(44, 'a')]) expect(challengeFrom(bad)).toBeUndefined();
expect(callbackUrl('abc_DEF-123')).toBe('quail-signin://done?code=abc_DEF-123');
// requestAppCode: posts JSON { challenge } to /api/app/code with content-type application/json and resolves body.code;
// a non-2xx rejects with the server's own `error` sentence; a 200 without a string code rejects.
// AppSignInView (render it as test/web-pages.test.ts renders ApproveView): shows the heading, the question and a
// button labelled "Sign in the app"; with `waiting` the button is disabled; with `done` it shows the return line.
// parseRoute('/app-signin') is { page: 'app-signin' }; desktopRoute({ page: 'app-signin' }) is { page: 'notFound' }.

// test/web-iosapp.test.ts
// appBridge() is undefined in a plain browser; with globalThis.webkit.messageHandlers.quailApp stubbed it is that handler.
// tellAppSignedOut(undefined) is false and posts nothing; with a bridge it posts { kind: 'signedOut' } once and is true.
// A bridge whose postMessage throws makes tellAppSignedOut false (the page then shows its own sign-in).
```

- [ ] **Step 2: Run them and see them fail**

Run: `npx vitest run test/web-appsignin.test.ts test/web-iosapp.test.ts`
Expected: FAIL, modules not found.

- [ ] **Step 3: Implement.**
  - `AppSignIn.tsx` follows `Approve.tsx`'s structure (`sign-in sign-in-inline`, `Card`, `Quail`). Exact copy: heading "Sign in the Quail app"; text "Sign the Quail app on this iPhone in? It will be able to do everything you can here."; button "Sign in the app"; supporting "To sign it out later, use Signed-in devices in Settings."; after the code is handed over: "Done. Go back to the Quail app if it didn't open by itself."; with no challenge: "This page is opened by the Quail app on your iPhone." `AppSignInView({ waiting, done, onConfirm })` is the pure view; `AppSignInPage({ challenge })` holds the state, calls `requestAppCode` once (the button is disabled while it waits) and then sets `location.href = callbackUrl(code)`.
  - `main.tsx`: read `challengeFrom(location.hash)` once, before anything navigates, when the starting route is `app-signin`, and keep it in a ref. `signedIn()` goes to `{ page: 'app-signin' }` instead of home when that ref holds a challenge. The page gets the challenge from the ref, not from `location.hash`.
  - `main.tsx`: when `state === 'signedOut'` and `tellAppSignedOut(appBridge())` is true (call it in an effect, once per sign-out), render the line "Signed out. Sign in from the Quail app." instead of `<SignIn>`.
  - If `test/web-contract.test.ts` or the parity inventory objects to the new page, add the entry it asks for in `docs/parity/inventory.json` and report it to the lead.

- [ ] **Step 4: Run the tests, then the whole check**

Run: `npx vitest run test/web-appsignin.test.ts test/web-iosapp.test.ts && npm run check`
Expected: PASS, check green.

- [ ] **Step 5: Commit**

```bash
git add web/src/appsignin.ts web/src/views/AppSignIn.tsx web/src/iosapp.ts web/src/router.ts web/src/main.tsx test/web-appsignin.test.ts test/web-iosapp.test.ts
git commit -m "feat(web): a page that signs the iPhone app in, and the page tells the app when it is signed out"
```

---

### Task 3: QuailKit, the app's rules as pure Swift

**Files:**
- Create: `ios/QuailKit/Package.swift`, `ios/QuailKit/Sources/QuailKit/{ServerAddress,Navigation,Capture,SignInAttempt,Replies,SessionCookie,Screen}.swift`, `ios/QuailKit/Tests/QuailKitTests/*.swift`, `ios/.gitignore`
- Modify: `biome.json` only if Biome would otherwise read files under `ios/` (see how `macos/` is kept out)

**Interfaces:**
- Consumes: the routes of Task 1 as wire shapes only.
- Produces (all `public`, `Sendable`, Foundation and CryptoKit only, no UIKit or WebKit):

```swift
public struct ServerAddress: Equatable, Sendable {
    public static let fallback = "https://quail.fly"
    public let origin: URL                      // scheme://host[:port], no path
    public var display: String { get }          // "quail.fly", "localhost:4318"
    public init(_ text: String) throws          // AddressError
    public func url(path: String, fragment: String? = nil) -> URL
    public func isSameOrigin(_ url: URL) -> Bool   // scheme, host and effective port all equal
}
public struct AddressError: Error, Equatable { public let message: String }

public struct NavigationRequest: Sendable { public var url: URL?; public var isMainFrame: Bool; public var fromTap: Bool }
public enum NavigationVerdict: Equatable, Sendable { case load, openOutside(URL), refuse }
public func verdict(for request: NavigationRequest, server: ServerAddress) -> NavigationVerdict

public enum CaptureKind: Sendable { case microphone, camera, cameraAndMicrophone }
public func grantsCapture(_ kind: CaptureKind, frameURL: URL?, isMainFrame: Bool, server: ServerAddress) -> Bool

public struct SignInAttempt: Sendable {
    public static let callbackScheme = "quail-signin"
    public let verifier: String
    public var challenge: String { get }
    public init()                               // 32 random bytes from SystemRandomNumberGenerator, base64url, no padding
    public init(verifier: String)
    public func signInURL(server: ServerAddress) -> URL        // <origin>/app-signin#<challenge>
    public func code(fromCallback url: URL) -> String?         // quail-signin://done?code=…, exactly one code of 20…100 [\w-]
}

public struct AppSession: Equatable, Sendable { public let session: String; public let maxAge: Int }
public struct SignInRefusal: Error, Equatable { public let message: String }
public func redeemRequest(server: ServerAddress, code: String, verifier: String) -> URLRequest
public func readRedeem(status: Int, body: Data) -> Result<AppSession, SignInRefusal>
public func meRequest(server: ServerAddress, session: String) -> URLRequest
public func readSignedIn(status: Int, body: Data) -> Bool

public let sessionCookieName = "__Host-quail"
public let sessionMaxAge = 30 * 24 * 60 * 60
public func sessionCookie(server: ServerAddress, session: String, maxAge: Int, now: Date) -> HTTPCookie?

public enum Screen: Equatable, Sendable { case checking, signedOut(String?), page, unreachable(String), badAddress(String) }
public enum Finding: Equatable, Sendable {
    case signedIn, notSignedIn, noAnswer(String), pageSaidSignedOut
    case sheetCancelled, signInRefused(String), pageFailedToLoad(String), retry
}
public func nextScreen(_ current: Screen, _ finding: Finding) -> Screen
```

- [ ] **Step 1: Write the package manifest and the failing tests.** `Package.swift`: tools 6.2, `platforms: [.iOS(.v26), .macOS(.v14)]`, one library `QuailKit`, one test target, and the Command Line Tools testing-plugin setting copied from `macos/QuailProtocol/Package.swift`. Tests, in Swift Testing, with these cases:

```swift
// ServerAddress
#expect(try ServerAddress("https://quail.fly").display == "quail.fly")
#expect(try ServerAddress("  HTTPS://Quail.Fly/ ").origin.absoluteString == "https://quail.fly")
#expect(try ServerAddress("http://localhost:4318").display == "localhost:4318")
// refused, each with a message that names "Settings, Quail, Server address":
// "", "quail.fly", "http://quail.fly", "http://127.0.0.1:4318", "https://quail.fly/app", "https://user@quail.fly",
// "https://quail.fly?x=1", "ftp://quail.fly", "https://"
#expect(a.isSameOrigin(URL(string: "https://quail.fly:443/c/1")!))
#expect(!a.isSameOrigin(URL(string: "https://quail.fly.evil.example/")!))
#expect(!a.isSameOrigin(URL(string: "http://quail.fly/")!))
#expect(!a.isSameOrigin(URL(string: "https://quail.fly:8443/")!))

// verdict, server https://quail.fly — one case per row of the spec's table:
// main frame https://quail.fly/c/1 (tap or not)                 → .load
// subframe https://quail.fly/mockup-frame.html                  → .load
// subframe about:blank, about:srcdoc, blob:https://quail.fly/uuid → .load
// main frame https://example.com/ fromTap                       → .openOutside(url)
// main frame https://maps.apple.com/?q=x fromTap                → .openOutside(url)
// main frame tel:+15035550142 fromTap, mailto:a@b.example fromTap → .openOutside(url)
// refuse: main frame https://example.com/ with fromTap false; subframe https://example.com/ (tap or not);
// subframe blob:https://example.com/uuid; main frame about:blank, blob:https://quail.fly/uuid, file:///etc/passwd,
// javascript:alert(1), data:text/html,x; tel:*67 and tel:12 and tel:+1503555014299999 (not "+? then 3 to 15 digits");
// tel: or mailto: with fromTap false; quail-signin://done?code=x; sms:1; url nil

// grantsCapture: true only for (.microphone, https://quail.fly/…, main frame). False for .camera,
// .cameraAndMicrophone, a subframe, https://example.com, frameURL nil.

// SignInAttempt
let a = SignInAttempt(verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")
#expect(a.challenge == "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM")
#expect(a.signInURL(server: s).absoluteString == "https://quail.fly/app-signin#E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM")
#expect(SignInAttempt().verifier.count == 43); two fresh attempts differ
#expect(a.code(fromCallback: URL(string: "quail-signin://done?code=\(code)")!) == code)
// nil for: another scheme, host other than "done", no code, two codes, a code of 19 or 101 characters, a code with "%2F"

// Replies
// redeemRequest: POST <origin>/api/app/redeem, Content-Type application/json, body {"code":…,"verifier":…},
//   httpShouldHandleCookies false, no Origin and no Cookie header, timeout 15 s
// readRedeem(200, {"session": 43 chars, "maxAge": 2592000}) → .success
// readRedeem(401, {"error":"That sign-in code did not work. Start again from the Quail app."}) → .failure with that sentence
// readRedeem(200, "<html>"), (200, {}), (200, {"session":"short","maxAge":1}), (200, {"session":ok,"maxAge":0}),
//   (500, "") → .failure("Sign-in did not finish. Try again.")
// meRequest: GET <origin>/auth/me, header Cookie "__Host-quail=<session>", httpShouldHandleCookies false
// readSignedIn true only for (200, {"signedIn":true,…}); false for {"signedIn":false}, {"signedIn":"true"}, "<html>", "", 401

// sessionCookie: name __Host-quail, value, domain "quail.fly" (no leading dot), path "/", isSecure, isHTTPOnly,
//   sameSitePolicy .sameSiteStrict, expiresDate == now + maxAge; nil for a session that is not 20…100 [\w-]

// nextScreen
// (.checking, .signedIn) → .page;  (.checking, .notSignedIn) → .signedOut(nil);  (.checking, .noAnswer(m)) → .unreachable(m)
// (.page, .notSignedIn) → .signedOut(nil);  (.page, .pageSaidSignedOut) → .signedOut(nil)
// (.page, .noAnswer(m)) → .page            // a dropped connection is the page's business once it is loaded
// (.page, .pageFailedToLoad(m)) → .unreachable(m)
// (.signedOut(nil), .sheetCancelled) → .signedOut(nil)
// (.signedOut(nil), .signInRefused(m)) → .signedOut(m);  (.signedOut(m), .signedIn) → .page
// (.unreachable(m), .retry) → .checking;  (.badAddress(m), anything but .retry) → .badAddress(m)
```

- [ ] **Step 2: Run them and see them fail**

Run: `swift test --package-path ios/QuailKit`
Expected: FAIL to compile, the types are missing.

- [ ] **Step 3: Implement the seven source files** to the signatures above. The address error's sentence: "Server address must be https://host with no path, or http://localhost:port (it is \(text)). Change it in Settings, Quail, Server address." `ios/.gitignore` holds `.build/`, `build/`, `xcuserdata/`, `Config/Local.xcconfig`, `DerivedData/`.

- [ ] **Step 4: Run the tests and the repo check**

Run: `swift test --package-path ios/QuailKit && npm run check`
Expected: all Swift tests pass; check green (Biome must not report files under `ios/`).

- [ ] **Step 5: Commit**

```bash
git add ios/QuailKit ios/.gitignore
git commit -m "feat(ios): the iPhone app's rules for addresses, navigation and sign-in"
```

---

### Task 4: The app shell

**Files:**
- Create: `ios/Quail.xcodeproj/project.pbxproj`, `ios/Quail.xcodeproj/xcshareddata/xcschemes/Quail.xcscheme`, `ios/Config/Quail.xcconfig`, `ios/Config/Local.example.xcconfig`, `ios/Quail/QuailApp.swift`, `ios/Quail/AppModel.swift`, `ios/Quail/Views/{RootView,SignedOutView,UnreachableView}.swift`, `ios/Quail/Web/{PageView,PageCoordinator}.swift`, `ios/Quail/Info.plist`, `ios/Quail/Settings.bundle/Root.plist`, `ios/Quail/Assets.xcassets/` (`AppIcon`, `Ground`, `AccentColor`), `scripts/ios-icon.mjs`

**Interfaces:**
- Consumes: everything Task 3 produces; the message handler name `quailApp` and message `{ kind: 'signedOut' }` (Task 2).
- Produces:
  - `@MainActor @Observable final class AppModel` with `private(set) var screen: Screen`, `private(set) var server: ServerAddress?`, `func start() async`, `func cameToFront() async`, `func found(_ finding: Finding)`, `func retry() async`, and `var signIn: () async -> Void` (a stub that does nothing until Task 5 fills it in).
  - `protocol SessionStoring { func session(for: ServerAddress) async -> String?; func save(_: AppSession, for: ServerAddress, now: Date) async -> Bool; func clear(for: ServerAddress) async }` with `WebSessionStore` over `WKWebsiteDataStore.default().httpCookieStore`.
  - Build command: `xcodebuild -project ios/Quail.xcodeproj -scheme Quail -destination 'generic/platform=iOS Simulator' -derivedDataPath ios/build CODE_SIGNING_ALLOWED=NO build`.

- [ ] **Step 1: The project.** A hand-written `project.pbxproj` (object version 77) with one app target `Quail`, the `Quail/` folder as a file-system-synchronised group, a local package reference to `QuailKit`, and `ios/Config/Quail.xcconfig` as the base configuration for Debug and Release. `Quail.xcconfig` sets `PRODUCT_BUNDLE_IDENTIFIER = fly.quail.app`, `IPHONEOS_DEPLOYMENT_TARGET = 26.0`, `TARGETED_DEVICE_FAMILY = 1`, `SWIFT_VERSION = 6.0`, `CODE_SIGN_STYLE = Automatic`, `GENERATE_INFOPLIST_FILE = YES`, `INFOPLIST_FILE = Quail/Info.plist`, `ASSETCATALOG_COMPILER_APPICON_NAME = AppIcon`, portrait as the only orientation, display name `Quail`, and ends with `#include? "Local.xcconfig"`. `Local.example.xcconfig` shows the two lines the author writes into the untracked `Local.xcconfig`: `DEVELOPMENT_TEAM = ` and an optional `PRODUCT_BUNDLE_IDENTIFIER`.
- [ ] **Step 2: Build it empty and see it succeed** (an `App` with an empty `WindowGroup`).

Run: the build command above.
Expected: `** BUILD SUCCEEDED **`.

- [ ] **Step 3: `Info.plist`, the Settings bundle and the assets.** `NSMicrophoneUsageDescription` "Quail uses the microphone when you talk to it."; `NSCameraUsageDescription` "Quail uses the camera when you attach a photo."; `NSAppTransportSecurity` with `NSAllowsLocalNetworking` true (the simulator's `http://localhost`); `UILaunchScreen` with `UIColorName` `Ground`. No `CFBundleURLTypes`. `Root.plist`: one `PSTextFieldSpecifier`, title "Server address", key `server_address`, default `https://quail.fly`, URL keyboard, no autocorrection or capitalisation. `Ground` is `#0f1717` in dark and the page's light ground in light (read it from `web/theme.js` or the stylesheet's light theme, and name the source in the commit body). `scripts/ios-icon.mjs` draws the sprite from `src/art` onto an opaque `#0f1717` square and writes `AppIcon.appiconset/icon-1024.png` with `node:zlib` (no dependency, no alpha channel).
- [ ] **Step 4: `AppModel`.** `start()` reads `UserDefaults.standard.string(forKey: "server_address") ?? ServerAddress.fallback`; a bad address gives `.badAddress(message)`. Otherwise it asks the store for the session: none → `found(.notSignedIn)` with no request; else sends `meRequest` with an ephemeral `URLSession` and maps the result: a transport error → `.noAnswer("\(server.display) did not answer.")`, `readSignedIn` true → saves the cookie again with `sessionMaxAge` (spec step 7) and `.signedIn`, false → clears the cookie and `.notSignedIn`. `cameToFront()` re-reads the address (a changed one restarts from `.checking`) and repeats the probe. `found` is `screen = nextScreen(screen, finding)`.
- [ ] **Step 5: The screens.** `RootView` switches on `model.screen`: `.checking` is the quail on `Ground`; `.page` is `PageView`; the others are `SignedOutView` (the quail, "Quail", a "Sign in with Safari" button calling `model.signIn`, the optional message, `server.display`) and `UnreachableView` ("Can't reach quail", the message, "Try again", `server.display`; for `.badAddress` the title is "Check the server address" and there is no button). Every screen's background is `Ground`. The quail is an `Image` from the asset catalog (add a `Quail` image set drawn by the same script).
- [ ] **Step 6: The web view.** `PageView` is a `UIViewRepresentable` over one `WKWebView`: default (persistent) data store, `allowsInlineMediaPlayback`, `allowsBackForwardNavigationGestures = false`, `isOpaque = false` with `Ground` behind it, `scrollView.contentInsetAdjustmentBehavior = .never`, and the script message handler `quailApp`. It loads `server.origin` once. `PageCoordinator` is thin and asks QuailKit for every decision:
  - `decidePolicyFor navigationAction`: `verdict(for:)` with `fromTap = navigationType == .linkActivated`; `.openOutside` calls `UIApplication.shared.open` and cancels; `.refuse` cancels.
  - `createWebViewWith`: the same verdict for the requested URL as a main-frame tap, and always returns `nil`.
  - `requestMediaCapturePermissionFor`: `.grant` when `grantsCapture` is true, else `.deny`.
  - `didFailProvisionalNavigation` and `didFail`: `model.found(.pageFailedToLoad("\(server.display) did not answer."))` unless the error is a cancelled navigation.
  - `webViewWebContentProcessDidTerminate`: reload.
  - `didReceive message`: only when `message.name == "quailApp"`, `message.frameInfo.isMainFrame`, the frame's origin is the server's, and the body is `["kind": "signedOut"]`: `model.found(.pageSaidSignedOut)`.
- [ ] **Step 7: Build, then run on a simulator against the local server.**

Run: the build command, then `npm run web` in one terminal and the app on an iPhone simulator with `server_address` set to `http://localhost:4318`.
Expected: `** BUILD SUCCEEDED **`; with no cookie the app shows the signed-out screen with `localhost:4318`; with the server stopped and a cookie present it shows "Can't reach quail"; an unparsable address shows "Check the server address". Report what was seen, with a screenshot of each screen.

- [ ] **Step 8: Commit**

```bash
git add ios/Quail.xcodeproj ios/Config ios/Quail scripts/ios-icon.mjs
git commit -m "feat(ios): an iPhone app that shows quail's page full screen"
```

---

### Task 5: Signing in from the app

**Files:**
- Create: `ios/Quail/SignIn/SignInSheet.swift`
- Modify: `ios/Quail/AppModel.swift`, `ios/Quail/Views/SignedOutView.swift`

**Interfaces:**
- Consumes: `SignInAttempt`, `redeemRequest`, `readRedeem`, `SessionStoring`, `Finding` (Tasks 3 and 4); the routes and page of Tasks 1 and 2.
- Produces: `@MainActor final class SignInSheet: NSObject, ASWebAuthenticationPresentationContextProviding { func callback(for url: URL) async throws -> URL }`; `AppModel.signIn` filled in.

- [ ] **Step 1: `SignInSheet`.** One `ASWebAuthenticationSession(url:callbackURLScheme:)` with `SignInAttempt.callbackScheme`, `prefersEphemeralWebBrowserSession = false` (Safari's own sign-in is reused), anchored on the key window. `ASWebAuthenticationSessionError.canceledLogin` is thrown as a `CancellationError`.
- [ ] **Step 2: `AppModel.signIn`.** Make a `SignInAttempt`; open the sheet at `attempt.signInURL(server:)`; a cancel → `found(.sheetCancelled)`; a callback with no readable code → `found(.signInRefused("Sign-in did not finish. Try again."))`; else send `redeemRequest` on an ephemeral `URLSession`, and for `.success` save the session with the store (a cookie the store refuses → `.signInRefused("This iPhone would not keep the sign-in. Try again.")`) then `found(.signedIn)`; for `.failure` → `found(.signInRefused(refusal.message))`; a transport error → `.signInRefused("\(server.display) did not answer. Try again.")`. The verifier lives only in this function's locals. The button is disabled while a sign-in is running.
- [ ] **Step 3: Build**

Run: the Task 4 build command.
Expected: `** BUILD SUCCEEDED **`.

- [ ] **Step 4: Try it on the simulator against `npm run web`.** Tap "Sign in with Safari", then Cancel in the sheet: the signed-out screen stays with no message. Then, if the simulator's Safari can sign in to `http://localhost:4318` (a passkey enrolled there with `quail web enroll`), finish the flow: the page loads signed in. First thing to record: whether the web view keeps the `Secure` cookie from `http://localhost`. If it does not, say so in the report; signed-in behaviour is then tried on the phone against `https://quail.fly` (Task 6) and nothing is added to work around it.
- [ ] **Step 5: Commit**

```bash
git add ios/Quail/SignIn ios/Quail/AppModel.swift ios/Quail/Views/SignedOutView.swift
git commit -m "feat(ios): the iPhone app signs in through Safari's sheet"
```

---

### Task 6: The lead's part

- [ ] `package.json`: `"ios:test": "swift test --package-path ios/QuailKit"`, `"ios:build"` (the Task 4 build command) and `"ios:icon": "node scripts/ios-icon.mjs"`. The working copy holds another session's unstaged edits to this file: back it up and stage through the index (memory: uncommitted doc edits).
- [ ] README.md: a section "The iPhone app" (what it is, building it from Xcode with a free account and `ios/Config/Local.xcconfig`, the 7-day reinstall, signing in, the Server address setting, what it leaves out). CHANGELOG.md: one line under `## [Unreleased]`. PLAN.md §5: an entry "**An iPhone app** (2026-12-23, owner request)" outside the 1.0 list, naming it the browser client's third home, with an unticked "Tried for real on the author's phone" step listing the spec's five checks. docs/web-seam.md: one row for `ios/` and a paragraph "How the iPhone app attaches".
- [ ] `npm run check` and `npm run ios:test` on `main`.
- [ ] Ask the author before deploying the server change to Fly and before pushing; the phone can't sign in until the deploy.
