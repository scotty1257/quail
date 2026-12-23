import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { callbackUrl, challengeFrom, requestAppCode } from '../web/src/appsignin';
import { desktopRoute, parseRoute, routePath } from '../web/src/router';
import { AppSignInPage, AppSignInView } from '../web/src/views/AppSignIn';

/** The PKCE challenge of RFC 7636 appendix B. */
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';

const view = (over: { waiting?: boolean; done?: boolean } = {}) =>
  renderToStaticMarkup(createElement(AppSignInView, { waiting: false, done: false, onConfirm: () => {}, ...over }));

/** A fetch that records its calls and answers each with `body` and `status`. */
function answering(body: string, status = 200) {
  const calls: [string, RequestInit | undefined][] = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    calls.push([url, init]);
    return new Response(body, { status });
  }) as typeof fetch;
  return { calls, fetchFn };
}

describe('the app sign-in link', () => {
  it('reads a challenge of exactly 43 base64url characters from the fragment, and nothing else', () => {
    expect(challengeFrom(`#${CHALLENGE}`)).toBe(CHALLENGE);
    const bad = ['', '#', '#short', `#${'a'.repeat(42)}`, `#${'a'.repeat(44)}`, '#has space'.padEnd(44, 'a')];
    for (const hash of [...bad, CHALLENGE]) expect(challengeFrom(hash), hash).toBeUndefined();
  });

  it('hands the code back on the scheme the app listens for', () => {
    expect(callbackUrl('abc_DEF-123')).toBe('quail-signin://done?code=abc_DEF-123');
  });

  it('is a page of quail web and not of the desktop app', () => {
    expect(parseRoute('/app-signin')).toEqual({ page: 'app-signin' });
    expect(routePath({ page: 'app-signin' })).toBe('/app-signin');
    expect(desktopRoute({ page: 'app-signin' })).toEqual({ page: 'notFound' });
  });
});

describe('asking for the one-time code', () => {
  it('posts the challenge and resolves the code', async () => {
    const { calls, fetchFn } = answering('{"code":"abc_DEF-123"}');
    expect(await requestAppCode(CHALLENGE, fetchFn)).toBe('abc_DEF-123');
    expect(calls).toEqual([
      [
        '/api/app/code',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ challenge: CHALLENGE }),
        },
      ],
    ]);
  });

  it("fails with the server's own sentence on a refusal, or its status without one", async () => {
    const refused = answering('{"error":"Too many sign-ins are waiting. Try again in a minute."}', 429);
    await expect(requestAppCode(CHALLENGE, refused.fetchFn)).rejects.toThrow(
      'Too many sign-ins are waiting. Try again in a minute.',
    );
    await expect(requestAppCode(CHALLENGE, answering('<html>', 502).fetchFn)).rejects.toThrow(
      'The server answered 502.',
    );
  });

  it('refuses a 200 that holds no code', async () => {
    for (const body of ['', '<html>captive portal</html>', 'null', '{}', '{"code":7}', '{"code":""}'])
      await expect(requestAppCode(CHALLENGE, answering(body).fetchFn), body).rejects.toThrow(
        'The server sent no sign-in code. Try again.',
      );
  });
});

describe('the app sign-in page', () => {
  it('asks whether to sign the app in', () => {
    const out = view();
    expect(out).toContain('Sign in the Quail app');
    expect(out).toContain(
      'Sign the Quail app on this iPhone in? It will be able to do everything you can here. Only continue if you just pressed Sign in with Safari in the Quail app.',
    );
    expect(out).toContain('Sign in the app');
    expect(out).toContain('To sign it out later, use Signed-in devices in Settings.');
    expect(out).not.toMatch(/<button[^>]* (?:aria-)?disabled/);
    expect(out).not.toMatch(/<main\b/);
  });

  it('disables the button while the code is on its way', () => {
    expect(view({ waiting: true })).toMatch(/<button[^>]* (?:aria-)?disabled/);
  });

  it('says how to get back once the code is handed over, with nothing left to press', () => {
    const out = view({ done: true }).replaceAll('&#x27;', "'");
    expect(out).toContain("Done. Go back to the Quail app if it didn't open by itself.");
    expect(out).not.toContain('<button');
  });

  it('says where it is opened from when the link has no challenge', () => {
    const out = renderToStaticMarkup(createElement(AppSignInPage, { challenge: undefined }));
    expect(out).toContain('This page is opened by the Quail app on your iPhone.');
    expect(out).not.toContain('<button');
  });
});
