import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { missingKeyAdvice, refusedKeyAdvice } from '../src/advice';
import { DEFAULTS } from '../src/config';
import { SessionHub } from '../src/engine/hub';
import { keyAdvice } from '../src/llm/keyadvice';
import { DEFAULT_PROVIDERS, remoteModel, setProviders } from '../src/llm/providers';
import * as store from '../src/store/db';
import { FakeViewer } from './fake-viewer';

/*
 * quail web never takes a key from a page, so /connect says how to set one on the server the page comes from. It told
 * every server to use `fly secrets`, and named a variable made from the provider's name. It never says what the app is
 * called, nor repeats a value that may be a key.
 */

beforeEach(() => {
  vi.stubEnv('FLY_APP_NAME', undefined);
  setProviders({
    ...DEFAULT_PROVIDERS,
    groq: { baseUrl: 'https://api.groq.com/openai/v1', apiKeyEnv: 'MY_GROQ_KEY' },
    bare: { baseUrl: 'https://llm.example/v1' },
    mlx: { baseUrl: 'http://127.0.0.1:8123/v1' },
  });
});
afterEach(() => {
  setProviders(DEFAULT_PROVIDERS);
  vi.unstubAllEnvs();
});

describe('what /connect says on a page', () => {
  it('names the provider’s own variable on Fly', () => {
    vi.stubEnv('FLY_APP_NAME', 'my-quail');
    expect(keyAdvice('openrouter')).toContain('fly secrets set OPENROUTER_API_KEY=…');
    expect(keyAdvice('groq')).toContain('fly secrets set MY_GROQ_KEY=…');
    expect(keyAdvice('bare')).toMatch(/apiKeyEnv.*\[providers\.bare\].*fly secrets set/);
    expect(keyAdvice('bare')).not.toContain('BARE_API_KEY');
  });

  it('never names the Fly app, which would tell whoever reads the page what to look for', () => {
    vi.stubEnv('FLY_APP_NAME', 'my-quail');
    for (const name of ['openrouter', 'groq', 'bare', 'local', 'nobody']) {
      expect(keyAdvice(name)).not.toContain('my-quail');
    }
  });

  it.each(['sk-or-v1-0123abcd', 'gsk_0123abcdEFGH', 'AKIA0123456789ABCDEF', 'ab12cd34ef56', 'KEY = x'])(
    'never repeats an apiKeyEnv that may be the key itself: %s',
    (pasted) => {
      setProviders({ ...DEFAULT_PROVIDERS, groq: { baseUrl: 'https://api.groq.com/openai/v1', apiKeyEnv: pasted } });
      for (const app of [undefined, 'my-quail']) {
        vi.stubEnv('FLY_APP_NAME', app);
        expect(keyAdvice('groq')).not.toContain(pasted);
      }
      expect(keyAdvice('groq')).toMatch(/apiKeyEnv under \[providers\.groq\].*name of a variable.*fly secrets set/);
      // What a message without a key, or with a wrong one, says on every surface.
      const groq = remoteModel('groq/m');
      if (!groq) throw new Error('no provider');
      expect(groq.keyHint).toBe('quail setup groq');
      for (const at of ['terminal', 'app', 'web'] as const) {
        expect(missingKeyAdvice(groq, at)).not.toContain(pasted);
        expect(refusedKeyAdvice(groq, at)).not.toContain(pasted);
      }
    },
  );

  it('names quail setup on any other server', () => {
    for (const name of ['nvidia', 'groq', 'bare']) {
      expect(keyAdvice(name)).toContain(`quail setup ${name}`);
      expect(keyAdvice(name)).not.toContain('fly');
    }
  });

  it.each([undefined, 'my-quail'])('says a model server of your own needs no key (Fly app: %s)', (app) => {
    vi.stubEnv('FLY_APP_NAME', app);
    for (const name of ['local', 'mlx']) {
      expect(keyAdvice(name)).toContain(`${name} needs no key`);
      expect(keyAdvice(name)).not.toMatch(/_API_KEY|fly/);
    }
  });
});

describe('/connect in a conversation on quail web', () => {
  const run = async (o: { keyAdvice?: (provider: string) => string }) => {
    store.closeDb();
    store.getDb(join(mkdtempSync(join(tmpdir(), 'quail-connect-db-')), 'quail.db'));
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'quail-connect-')));
    const hub = new SessionHub({ config: structuredClone(DEFAULTS), roots: [root], ...o });
    const page = new FakeViewer(hub);
    const opened = await page.call('session.open', { cwd: root, mode: 'chat' });
    if (!opened.ok) throw new Error(opened.error.message);
    const { sessionId } = opened.result;
    expect(await page.call('command.invoke', { sessionId, line: '/connect groq' })).toMatchObject({ ok: true });
    const events = page.frames.flatMap((f) => (f.kind === 'event' ? [f] : []));
    await hub.closeAll();
    return {
      notices: events.flatMap((f) => (f.event?.type === 'notice' ? [f.event.text] : [])),
      opens: events.flatMap((f) => (f.controller?.kind === 'client.effect' ? [f.controller.surface] : [])),
    };
  };

  it('names a provider on one line, as it was typed', () => {
    expect(keyAdvice('no\nsuch\u202eone')).toBe('No provider is called no\\nsuch\\u202eone.');
  });

  it('answers with the server’s own step', async () => {
    expect(await run({ keyAdvice })).toEqual({ notices: [keyAdvice('groq')], opens: [] });
  });

  it('still asks the page to open where keys are kept when the engine has no advice: the Mac app', async () => {
    expect(await run({})).toEqual({ notices: [], opens: ['connect'] });
  });
});
