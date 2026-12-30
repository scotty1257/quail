import { readFileSync } from 'node:fs';

/** Yahoo Finance for the finance tools' tests: canned charts, searches and figures, and 503 for any other host. */

// biome-ignore lint/suspicious/noExplicitAny: the tests reach into Yahoo's replies to change one field.
export type Json = any;
export const financeFixture = (name: string): Json =>
  JSON.parse(readFileSync(new URL(`./fixtures/finance/${name}.json`, import.meta.url), 'utf8'));

/** A chart reply: Apple's captured one with its metadata, and optionally its closes, changed. */
export function chartReply(meta: Json = {}, close?: (number | null)[], from = 'chart-aapl-1d'): Json {
  const body = financeFixture(from);
  const result = body.chart.result[0];
  Object.assign(result.meta, meta);
  if (close) {
    result.timestamp = close.map((_, i) => 1_798_036_200 + i * 300);
    result.indicators.quote[0].close = close;
  }
  return body;
}

/** A session of a daily chart: its day, its close and, after a dividend or a split, another adjusted close. */
export type Session = [day: string, close: number | null, adjusted?: number | null];

/** A daily chart reply with adjusted closes, each session stamped at the open in New York as Yahoo does: a fund's. */
export function dailyReply(sessions: Session[], meta: Json = {}): Json {
  const body = chartReply({
    symbol: 'FXAIX',
    longName: 'Fidelity 500 Index Fund',
    instrumentType: 'MUTUALFUND',
    ...meta,
  });
  const result = body.chart.result[0];
  result.timestamp = sessions.map(([day]) => Date.parse(`${day}T14:30:00Z`) / 1000);
  result.indicators.quote[0].close = sessions.map(([, close]) => close);
  result.indicators.adjclose = [{ adjclose: sessions.map(([, close, adjusted = close]) => adjusted) }];
  return body;
}

export class FakeYahoo {
  /** Every address asked for, in order. */
  asked: URL[] = [];
  /** A chart by symbol and then range (see rangeOf); a number is an HTTP status, and a symbol that is missing is a 404. */
  charts: Record<string, Json | number | ((range: string) => Json | number)> = {};
  /** A search reply by its query; none is an empty result. */
  searches: Record<string, Json> = {};
  /** Company figures by symbol; a number is an HTTP status. */
  companies: Record<string, Json | number> = {};

  reset() {
    this.asked = [];
    this.charts = {};
    this.searches = {};
    this.companies = {};
  }

  /** `SYMBOL range` for each chart asked for. */
  get chartsAsked(): string[] {
    return this.asked
      .filter((u) => u.pathname.startsWith('/v8/finance/chart/'))
      .map((u) => `${lastPart(u)} ${rangeOf(u)}`);
  }
  get searched(): (string | null)[] {
    return this.asked.filter((u) => u.pathname === '/v1/finance/search').map((u) => u.searchParams.get('q'));
  }

  reply(url: URL): Response {
    this.asked.push(url);
    if (url.host === 'fc.yahoo.com')
      return new Response('', { status: 404, headers: { 'Set-Cookie': 'A3=test-cookie; Domain=.yahoo.com' } });
    if (url.host !== 'query1.finance.yahoo.com') return new Response('unavailable', { status: 503 });
    if (url.pathname === '/v1/test/getcrumb') return new Response('test-crumb');
    if (url.pathname === '/v1/finance/search')
      return answer(this.searches[url.searchParams.get('q') ?? ''] ?? { quotes: [] });
    if (url.pathname.startsWith('/v8/finance/chart/')) {
      const chart = this.charts[lastPart(url)];
      return answer(typeof chart === 'function' ? chart(rangeOf(url)) : chart);
    }
    if (url.pathname.startsWith('/v10/finance/quoteSummary/')) return answer(this.companies[lastPart(url)]);
    return new Response('unavailable', { status: 503 });
  }
}

/** The range a chart was asked for; explicit bounds are how quail asks for this year. */
const rangeOf = ({ searchParams: p }: URL) => p.get('range') ?? (p.has('period1') && p.has('period2') ? 'ytd' : '');
const lastPart = (url: URL) => decodeURIComponent(url.pathname.split('/').at(-1) ?? '');
const answer = (body: Json | number | undefined) =>
  typeof body === 'number' || body === undefined
    ? new Response('', { status: body ?? 404 })
    : Response.json(structuredClone(body));
