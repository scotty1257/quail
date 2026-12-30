import { stripVTControlCharacters } from 'node:util';
import { renderToString } from 'ink';
import { createElement } from 'react';
import { describe, expect, it } from 'vitest';
import type { Session } from '../src/agent/session';
import { branchLabel, Header } from '../src/ui/header';
import { type BarState, StatusBar, statusGroups } from '../src/ui/statusbar';

/** A code-mode session with a few turns behind it, as the bar and header read it. */
function session(over: Record<string, unknown> = {}): Session {
  return {
    mode: 'code',
    auto: true,
    planMode: false,
    model: 'ornith-1.5:9b',
    think: true,
    grounding: 'off',
    cwd: '/tmp/repos/sign_in',
    title: 'sign-in page with vite',
    gitBranch: 'main',
    gitChanges: 3,
    plan: [
      { step: 'a', status: 'done' },
      { step: 'b', status: 'done' },
      { step: 'c', status: 'pending' },
      { step: 'd', status: 'pending' },
      { step: 'e', status: 'pending' },
    ],
    perf: { requests: 4, reuse: 0.97, promptTokens: 12_000, decodeTokens: 400 },
    settings: {},
    config: { permissions: {} },
    egress: { taint: 'read .env' },
    privateTaint: () => undefined,
    ...over,
  } as unknown as Session;
}

const bar = (s: Session, columns: number, extra: Record<string, unknown> = {}) =>
  stripVTControlCharacters(
    renderToString(
      createElement(StatusBar, {
        session: s,
        ctxPct: 34,
        tps: 41,
        lastTurn: 18,
        exitArmed: false,
        modelReady: true,
        frame: 0,
        columns,
        header: true,
        ...extra,
      }),
      { columns },
    ),
  );

describe('the status bar', () => {
  it('shows two rows: the model, then the session, with wide gaps', () => {
    const out = bar(session(), 120).split('\n');
    // A blank row keeps the bar apart from the input.
    expect(out[0].trim()).toBe('');
    expect(out[1]).toMatch(/code {2} ⏵⏵ auto {5}ornith-1\.5:9b {4}✻ think {4}ctx ▰▰▱▱▱ 34% {4}41 tok\/s/);
    expect(out[2]).toMatch(/↻ 97% cached {4}last turn 18\.0s {4}12\.4k tokens {4}▤ 2\/5 {4}⚿ net asks/);
  });
  it('leaves out groups with nothing to show', () => {
    const s = session({ perf: { requests: 1, reuse: 0, promptTokens: 0, decodeTokens: 0 }, plan: [], egress: {} });
    const out = bar(s, 120, { lastTurn: undefined }).split('\n');
    expect(out[2]?.trim() ?? '').toBe('');
  });
  it('drops low-priority groups on a narrow terminal and keeps the warnings', () => {
    const out = bar(session(), 64).split('\n');
    expect(out[1]).toContain('⏵⏵ auto');
    expect(out[1]).toContain('ornith-1.5:9b');
    expect(out[1]).not.toContain('tok/s');
    expect(out[2]).toContain('⚿ net asks');
    expect(out[2]).not.toContain('tokens');
    for (const line of out) expect(line.length).toBeLessThanOrEqual(64);
  });
  it('keeps one row when asked, with the warnings moved up', () => {
    const out = bar(session(), 50, { rows: 1 }).split('\n');
    expect(out).toHaveLength(2);
    expect(out[1]).toContain('⚿ net asks');
  });
  it('keeps the approval badge and the context reading at 80 and 60 columns, even with a long model name', () => {
    const s = session({ auto: false, model: 'local/ornith-1.5-35b-a3b-q4_k_m' });
    for (const columns of [80, 60])
      for (const rows of [1, 2] as const) {
        const out = bar(s, columns, { rows }).split('\n');
        expect(out[1], `${columns}x${rows}`).toContain('ask first');
        expect(out[1], `${columns}x${rows}`).toContain('34%');
        for (const line of out) expect(line.length).toBeLessThanOrEqual(columns);
      }
  });
  it('still gives way to the quit prompt', () => {
    expect(bar(session(), 120, { exitArmed: true })).toContain('Press ctrl+c again to quit');
  });
  it('shows the branch and folder itself when there is no header', () => {
    const out = bar(session(), 120, { header: false }).split('\n');
    expect(out[2]).toContain('⎇ main');
    expect(out[2]).toMatch(/sign_in\s*$/);
  });
  it('right-aligns a custom status line', () => {
    const out = bar(session(), 120, { custom: 'deploy: green' }).split('\n');
    expect(out[2]).toMatch(/deploy: green\s*$/);
  });
});

it('says that the network asks after a secret, and not after an ordinary file outside the project', () => {
  expect(bar(session(), 160)).toContain('net asks');
  const egress = { anyRead: 'read ~/notes.txt (a file outside the project)' } as Session['egress'];
  expect(bar(session({ egress }), 160)).not.toContain('net asks');
});

describe('statusGroups', () => {
  const base: BarState = { model: 'm', think: false, ctxPct: 0, tokens: 0, jobs: 0, untrusted: false, netAsks: false };
  it('omits empty groups', () => {
    const [first, second] = statusGroups(base);
    expect(first.map((g) => g.key)).toEqual(['model', 'think']);
    expect(second).toEqual([]);
  });
  it('ranks warnings above details', () => {
    const [, second] = statusGroups({ ...base, tokens: 10, untrusted: true, netAsks: true, reuse: 0.5 });
    const rank = Object.fromEntries(second.map((g) => [g.key, g.priority]));
    expect(rank.egress).toBeGreaterThan(rank.cache);
    expect(rank.trust).toBeGreaterThan(rank.tokens);
  });
  it('points at the settings file, not at /trust, when quail can’t read it', () => {
    const hint = (s: Partial<Session['settings']>) => bar(session({ settings: s as Session['settings'] }), 160);
    expect(hint({ untrusted: 'x' })).toContain('▲ /trust');
    expect(hint({ unreadable: 'x' })).toContain('▲ fix settings.toml');
    expect(hint({ unreadable: 'x' })).not.toContain('/trust');
    expect(hint({ mistakes: 'x' })).toContain('▲ fix settings.toml');
    expect(hint({})).not.toContain('▲');
  });
});

describe('the header', () => {
  const head = (s: Session, columns: number) =>
    stripVTControlCharacters(renderToString(createElement(Header, { session: s, columns }), { columns }));
  it('shows the wordmark and title on the left, the folder and branch on the right', () => {
    const out = head(session(), 100);
    expect(out).toMatch(/^ {2}quail {3}sign-in page with vite\s+\/tmp\/repos\/sign_in {3}⎇ main {2}±3$/);
  });
  it('says the conversation is new until it has a title', () => {
    expect(head(session({ title: null }), 100)).toContain('new conversation');
  });
  it('cuts the title first, then the folder from the start', () => {
    const mid = head(session(), 56);
    expect(mid).toContain('/tmp/repos/sign_in');
    expect(mid).toContain('…');
    expect(mid.length).toBeLessThanOrEqual(56);
    const narrow = head(session(), 36);
    expect(narrow).not.toContain('sign-in');
    expect(narrow).toMatch(/…\S*sign_in/);
    expect(narrow).toContain('⎇ main');
  });
  it('labels a clean checkout without a count', () => {
    expect(branchLabel({ gitBranch: 'main', gitChanges: 0 })).toBe('⎇ main');
    expect(branchLabel({ gitBranch: '', gitChanges: 0 })).toBe('');
  });
});
