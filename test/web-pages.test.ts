import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { parseRoute, routePath } from '../web/src/router';
import { ApproveView, approveDevice, pendingDevice } from '../web/src/views/Approve';
import { HealthPage } from '../web/src/views/Health';
import { MemoryView } from '../web/src/views/Memory';
import { cloneParams } from '../web/src/views/Projects';
import { findSessions, SessionList } from '../web/src/views/Sessions';
import { SettingsView } from '../web/src/views/Settings';
import { creationOptions, credentialJSON, fromB64url, toB64url } from '../web/src/webauthn';

const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);

describe('the router', () => {
  it('routes parse and build', () => {
    const cases: [string, ReturnType<typeof parseRoute>][] = [
      ['/', { page: 'home' }],
      ['/c/abc-123', { page: 'conversation', id: 'abc-123' }],
      ['/sessions', { page: 'sessions' }],
      ['/projects', { page: 'projects' }],
      ['/memory', { page: 'memory' }],
      ['/settings', { page: 'settings' }],
      ['/health', { page: 'health' }],
      ['/signin', { page: 'signin' }],
      ['/enroll', { page: 'enroll' }],
      ['/approve', { page: 'approve' }],
    ];
    for (const [path, route] of cases) {
      expect(parseRoute(path)).toEqual(route);
      expect(routePath(route)).toBe(path);
    }
    expect(parseRoute('/memory/')).toEqual({ page: 'memory' });
    expect(parseRoute('/c/../etc')).toEqual({ page: 'notFound' });
    expect(parseRoute('/nowhere')).toEqual({ page: 'notFound' });
  });
});

const memory = (over: Record<string, unknown>) => ({
  id: 1,
  uid: 'u1',
  text: 'Lives in Leeds',
  kind: 'identity',
  source: 'auto',
  sessionId: null,
  sensitive: false,
  status: 'active',
  supersededBy: null,
  created: Date.UTC(2026, 10, 3),
  updated: Date.UTC(2026, 10, 3),
  lastUsed: null,
  uses: 0,
  ...over,
});

describe('the memory page', () => {
  it('the memory page groups by kind and shows the source conversation', () => {
    const out = html(
      createElement(MemoryView, {
        memories: [
          memory({ uid: 'a', text: 'Prefers tea', kind: 'preference', sessionId: 's-42' }),
          memory({ uid: 'b', text: 'Lives in Leeds', kind: 'identity', source: 'user' }),
          memory({ uid: 'c', text: 'Has a bank PIN', kind: 'fact', sensitive: true }),
        ] as never,
        profile: { sections: { identity: 'A developer in Leeds.' }, builtAt: 1, fromEvents: 1 } as never,
        actions: {} as never,
      }),
    );
    const headings = [...out.matchAll(/<h3[^>]*>([^<]+)<\/h3>/g)].map((m) => m[1]);
    expect(headings).toEqual(['Who you are', 'Preferences', 'Facts']);
    expect(out).toContain('href="/c/s-42"');
    expect(out).toContain('Saved automatically');
    expect(out).toContain('You added this');
    expect(out).toMatch(/class="badge sensitive"[^>]*>Sensitive</);
    expect(out).toContain('A developer in Leeds.');
  });
});

describe('the settings page', () => {
  it('settings shows a machine-only key as read-only', () => {
    const out = html(
      createElement(SettingsView, {
        fields: [
          {
            key: 'maxSteps',
            section: 'Agent',
            label: 'Max steps',
            help: 'Steps per turn.',
            kind: 'number',
            applies: 'now',
            value: 40,
            editable: true,
          },
          {
            key: 'autoApprove',
            section: 'Agent',
            label: 'Auto-approve',
            help: 'Approve without asking.',
            kind: 'bool',
            applies: 'now',
            value: false,
            editable: false,
          },
        ],
        onSet: async () => undefined,
      }),
    );
    expect(out).toMatch(/<input[^>]*id="field-maxSteps"(?![^>]*disabled)[^>]*>/);
    expect(out).toMatch(/<input[^>]*id="field-autoApprove"[^>]*disabled=""[^>]*>/);
    expect(out).toContain('Set in config.toml on the machine');
  });
});

describe('the sessions page', () => {
  it('sessions search sends the query and renders the hits', async () => {
    const sent: [string, unknown][] = [];
    const request = async (method: string, params: unknown) => {
      sent.push([method, params]);
      return {
        sessions: [
          { id: 's1', mode: 'code', model: 'm', title: 'Fix the parser', cwd: '/p/site', created: 1, updated: 2 },
        ],
      };
    };
    const hits = await findSessions(request as never, '  parser ');
    expect(sent).toEqual([['sessions.list', { query: 'parser', limit: 50 }]]);
    const out = html(createElement(SessionList, { sessions: hits, actions: {} as never }));
    expect(out).toContain('href="/c/s1"');
    expect(out).toContain('Fix the parser');
    expect(out).toContain('site');
  });
});

describe('the passkey ceremony in the page', () => {
  it("turns the server's JSON options into the browser's buffers and a credential back into JSON", () => {
    const bytes = new Uint8Array([0, 1, 250, 255, 62, 63]);
    expect([...fromB64url(toB64url(bytes))]).toEqual([...bytes]);
    expect(toB64url(bytes)).not.toMatch(/[+/=]/);

    const create = creationOptions({
      challenge: toB64url(new Uint8Array([9, 9])),
      user: { id: toB64url(new Uint8Array([1])), name: 'owner', displayName: 'owner' },
      excludeCredentials: [{ id: toB64url(new Uint8Array([7])), type: 'public-key' }],
      rp: { name: 'quail', id: 'quail.example' },
      pubKeyCredParams: [],
    });
    expect([...new Uint8Array(create.challenge as ArrayBuffer)]).toEqual([9, 9]);
    expect([...new Uint8Array(create.user.id as ArrayBuffer)]).toEqual([1]);
    expect([...new Uint8Array(create.excludeCredentials?.[0].id as ArrayBuffer)]).toEqual([7]);

    const json = credentialJSON({
      id: 'abc',
      rawId: new Uint8Array([1, 2]).buffer,
      type: 'public-key',
      response: { clientDataJSON: new Uint8Array([3]).buffer, attestationObject: new Uint8Array([4]).buffer },
      getClientExtensionResults: () => ({}),
    } as never);
    expect(json).toMatchObject({
      id: 'abc',
      rawId: 'AQI',
      response: { clientDataJSON: 'Aw', attestationObject: 'BA' },
    });
  });
});

describe('the health page', () => {
  it('names the engine version, as quail --version does', () => {
    const out = html(createElement(HealthPage, { request: (async () => ({})) as never, version: '0.42.0' }));
    expect(out).toContain('quail 0.42.0');
  });
});

describe('the projects page', () => {
  it('clones with an optional name, so a second working copy can sit beside the first', () => {
    expect(cloneParams(' https://github.com/me/site.git ', '')).toEqual({ url: 'https://github.com/me/site.git' });
    expect(cloneParams('https://github.com/me/site.git', ' site-2 ')).toEqual({
      url: 'https://github.com/me/site.git',
      name: 'site-2',
    });
  });
});

describe('the device approval page', () => {
  it('names the device and its check letters, and approves with the code from the link', async () => {
    const out = html(
      createElement(ApproveView, { link: { device: 'studio mac', check: 'A1B2C3' }, onApprove: () => {} }),
    );
    expect(out).toContain('studio mac');
    expect(out).toContain('A1B2C3');
    expect(out).toContain('Approve studio mac');

    const calls: [string, RequestInit | undefined][] = [];
    const fetchFn = (async (url: string, init?: RequestInit) => {
      calls.push([url, init]);
      return new Response(
        JSON.stringify(init ? { approved: 'studio mac' } : { device: 'studio mac', check: 'A1B2C3' }),
      );
    }) as typeof fetch;
    expect(await pendingDevice('abc_DEF-123', fetchFn)).toEqual({ device: 'studio mac', check: 'A1B2C3' });
    expect(calls[0][0]).toBe('/api/device/pending?code=abc_DEF-123');
    await approveDevice('abc_DEF-123', fetchFn);
    expect(calls[1]).toEqual([
      '/api/device/approve',
      expect.objectContaining({ method: 'POST', body: '{"code":"abc_DEF-123"}' }),
    ]);
  });

  it("says what to do when the link has expired, in the server's words", async () => {
    const gone = (async () =>
      new Response(JSON.stringify({ error: 'That link has expired or was used. Run quail remote login again.' }), {
        status: 404,
      })) as unknown as typeof fetch;
    await expect(pendingDevice('abc_DEF-123', gone)).rejects.toThrow(/Run quail remote login again/);
  });
});
