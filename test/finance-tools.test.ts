import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULTS } from '../src/config';
import { approvalChoices, toolVerb } from '../src/interaction/approvals';
import type { QuoteDisplay } from '../src/interaction/finance';
import { toolsFor } from '../src/modes';
import { financeTools } from '../src/tools/finance';
import { resetYahooSession } from '../src/tools/finance/yahoo';
import { parseArgs, type ToolResult, toOllamaTool } from '../src/tools/registry';
import { financeCard } from '../src/ui/financelines';
import { chartReply, FakeYahoo, financeFixture, type Json } from './fake-yahoo';
import { toolCtx } from './helpers';

/** The `quote` and `company` tools against canned Yahoo replies: the text the model reads, byte for byte, and the card. */

const yahoo = new FakeYahoo();
const CARD_LINE =
  'The user already sees these figures on a card with a chart. Answer in one or two sentences: give a figure only if the user asked for it, and do not list the others or describe the card.';
/** After hours are over on the day Apple's chart was captured. */
const CLOSED = Date.parse('2026-12-24T02:00:00Z');

beforeEach(() => {
  yahoo.reset();
  resetYahooSession();
  yahoo.charts.AAPL = chartReply();
  yahoo.searches.apple = financeFixture('search-apple');
  yahoo.companies.AAPL = financeFixture('summary-aapl');
  vi.stubEnv('TZ', 'America/New_York');
  vi.spyOn(Date, 'now').mockReturnValue(CLOSED);
  vi.stubGlobal('fetch', async (input: string | URL) => yahoo.reply(new URL(String(input))));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const toolNamed = (name: string) => {
  const tool = financeTools.find((t) => t.name === name);
  if (!tool) throw new Error(`no ${name} tool`);
  return tool;
};
async function run(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult> {
  const ctx = toolCtx('/tmp');
  const result = await toolNamed(name).run(args as never, signal ? { ...ctx, signal } : ctx);
  return typeof result === 'string' ? { output: result } : result;
}
const quote = (symbols: string, range?: string) => run('quote', { symbols, ...(range ? { range } : {}) });
const company = (name: string) => run('company', { company: name });
const quotesOf = (r: ToolResult) => (r.finance as QuoteDisplay).quotes;

const NVDA = { symbol: 'NVDA', longName: 'NVIDIA Corporation', regularMarketPrice: 220, previousClose: 200 };
const AMD = { symbol: 'AMD', longName: 'Advanced Micro Devices, Inc.', regularMarketPrice: 90, previousClose: 100 };

describe('quote, one symbol', () => {
  it('says the price, the change, the range and the time, and carries the card', async () => {
    const result = await quote('apple');
    expect(result.output).toBe(
      [
        'Apple Inc. (AAPL), NasdaqGS: 342.43 USD, up 0.89 (+0.26%) last session. Range low 340.38, high 343.11. As of Wed 23 Dec, 4:00 PM EST, market closed.',
        CARD_LINE,
      ].join('\n'),
    );
    expect(result.summary).toBe('AAPL 342.43 USD, up 0.26%');
    expect(result.finance).toMatchObject({ kind: 'quote', at: CLOSED, range: '1d' });
    expect(quotesOf(result)[0]).toMatchObject({
      symbol: 'AAPL',
      price: 342.43,
      previousClose: 341.54,
      state: 'closed',
    });
  });

  it.each([
    ['2026-12-23T18:00:00Z', 'today', 'market open'],
    ['2026-12-23T23:00:00Z', 'today', 'after hours'],
    ['2026-12-23T12:00:00Z', 'last session', 'before the open'],
  ])('at %s says %s, %s', async (now, when, state) => {
    vi.mocked(Date.now).mockReturnValue(Date.parse(now));
    const { output } = await quote('AAPL');
    expect(output).toContain(`(+0.26%) ${when}. `);
    expect(output).toContain(`EST, ${state}.`);
  });

  it('says last session of a share last traded the day before, though the market is open', async () => {
    vi.mocked(Date.now).mockReturnValue(Date.parse('2026-12-23T18:00:00Z'));
    yahoo.charts.AAPL = chartReply({
      regularMarketTime: Date.parse('2026-12-22T23:00:00Z') / 1000,
    });
    const { output } = await quote('AAPL');
    expect(output).toContain('(+0.26%) last session. ');
    expect(output).toContain('As of Tue 22 Dec, 6:00 PM EST, market open.');
  });

  it('says last session of a fund, though Yahoo stamps its price this morning', async () => {
    vi.mocked(Date.now).mockReturnValue(Date.parse('2026-12-23T18:00:00Z'));
    yahoo.charts.VFIAX = chartReply({
      symbol: 'VFIAX',
      instrumentType: 'MUTUALFUND',
      regularMarketTime: Date.parse('2026-12-23T13:07:00Z') / 1000,
    });
    const result = await quote('VFIAX');
    expect(result.output).toContain('(+0.26%) last session. ');
    expect(result.output).toContain('As of Wed 23 Dec, 8:07 AM EST, market closed.');
    expect(quotesOf(result)[0].state).toBe('closed');
  });

  it("fetches the page's four ranges and the asked one, each once", async () => {
    await quote('AAPL');
    expect(yahoo.chartsAsked.sort()).toEqual(['AAPL 1d', 'AAPL 1mo', 'AAPL 1y', 'AAPL 5y']);
    yahoo.asked = [];
    const result = await quote('AAPL', '6mo');
    expect(yahoo.chartsAsked.sort()).toEqual(['AAPL 1d', 'AAPL 1mo', 'AAPL 1y', 'AAPL 5y', 'AAPL 6mo']);
    expect(quotesOf(result)[0].series).toHaveLength(5);
  });

  it.each([
    ['5d', 'over 5 days'],
    ['1mo', 'over 1 month'],
    ['6mo', 'over 6 months'],
    ['1y', 'over 1 year'],
    ['5y', 'over 5 years'],
    ['max', 'all time'],
  ])('measures %s from its first close and says "%s"', async (range, words) => {
    yahoo.charts.AAPL = (r: string) => (r === range ? chartReply({}, [400, 300, 342.43]) : chartReply());
    const { output } = await quote('AAPL', range);
    expect(output).toContain(`342.43 USD, down 57.57 (-14.39%) ${words}. Range low 300.00, high 400.00. As of`);
  });

  it('measures this year from last year’s final close, in the text and on the card', async () => {
    yahoo.charts.AAPL = (r: string) => {
      if (r !== 'ytd') return chartReply();
      const body = chartReply({}, [250, 271.86, 272.01, 342.43]);
      body.chart.result[0].timestamp = ['2025-12-30', '2025-12-31', '2026-01-02', '2026-12-23'].map(
        (day) => Date.parse(`${day}T14:30:00Z`) / 1000,
      );
      return body;
    };
    const result = await quote('AAPL', 'ytd');
    expect(result.output).toContain('342.43 USD, up 70.57 (+25.96%) this year. Range low 272.01, high 342.43.');
    expect(quotesOf(result)[0].series.find((s) => s.range === 'ytd')?.c).toEqual([271.86, 272.01, 342.43]);
  });

  it('says a price that has not moved is unchanged', async () => {
    yahoo.charts.AAPL = chartReply({ previousClose: 342.43 });
    const result = await quote('AAPL');
    expect(result.output).toContain('342.43 USD, unchanged last session.');
    expect(result.summary).toBe('AAPL 342.43 USD, unchanged');
  });

  it("takes yesterday's close from the day's chart, not from a longer one", async () => {
    yahoo.charts.AAPL = (r: string) => (r === '1d' ? chartReply() : chartReply({ previousClose: 1 }));
    expect(quotesOf(await quote('AAPL', '1y'))[0].previousClose).toBe(341.54);
  });

  it('still answers when only ranges for the card’s tabs fail, says nothing of them, and the card lacks them', async () => {
    yahoo.charts.AAPL = (r: string) => (r === '1d' || r === '6mo' ? chartReply() : 429);
    const day = await quote('AAPL');
    expect(day.output).toContain('342.43 USD, up 0.89 (+0.26%) last session.');
    expect(day.output).not.toMatch(/Yahoo|history/);
    expect(quotesOf(day)[0].series.map((s) => s.range)).toEqual(['1d']);
    expect(quotesOf(await quote('AAPL', '6mo'))[0].series.map((s) => s.range)).toEqual(['1d', '6mo']);
  });

  it.each([
    ['asked range', '1y'],
    ['day, which gives the price and yesterday’s close,', '1d'],
  ])('is an error when the %s is refused, and never "no history" or "unchanged"', async (_what, failing) => {
    yahoo.charts.AAPL = (r: string) => (r === failing ? 429 : chartReply());
    await expect(quote('AAPL', '1y')).rejects.toThrow(
      'Yahoo Finance refused the request (HTTP 429). Wait a minute and ask again.',
    );
  });

  it('says there is no history only when Yahoo answered with none', async () => {
    yahoo.charts.AAPL = (r: string) => (r === '6mo' ? chartReply({}, [null, null]) : chartReply());
    const result = await quote('AAPL', '6mo');
    expect(result.output).toContain('342.43 USD. No price history for 6 months. As of Wed 23 Dec');
    expect(result.summary).toBe('AAPL 342.43 USD');
    expect(result.finance).toBeDefined();
  });

  it('says there is no starting price for a future whose first close was zero', async () => {
    const oil = { symbol: 'CL=F', instrumentType: 'FUTURE' };
    yahoo.charts['CL=F'] = (r: string) => chartReply(oil, r === '1y' ? [0, 5, 342.43] : undefined);
    const { output } = await quote('oil', '1y');
    expect(output).toContain('342.43 USD. No starting price to compare with. Range low 0.00, high 342.43.');
  });

  it('leaves out a series that cannot be charted, and keeps the numbers', async () => {
    yahoo.charts.AAPL = chartReply({}, [null, 342]);
    const result = await quote('AAPL');
    expect(quotesOf(result)[0].series).toEqual([]);
    expect(result.output).toContain('342.43 USD, up 0.89 (+0.26%) last session.');
  });

  it('leaves out a volume of zero, which is Yahoo not reporting one', async () => {
    yahoo.charts['EURUSD=X'] = financeFixture('chart-eurusd-1mo');
    const result = await quote('EUR/USD', '1mo');
    expect(quotesOf(result)[0]).not.toHaveProperty('volume');
    expect(result.output).toContain(
      'EUR/USD (EURUSD=X), Currency: 1.0692 USD, down 0.0216 (-1.98%) over 1 month. Range low 1.0692, high 1.0970.',
    );
  });

  it.each([
    ['USX', 'US cents'],
    ['GBp', 'pence'],
  ])('says %s is %s', async (currency, words) => {
    yahoo.charts['ZW=F'] = chartReply({
      symbol: 'ZW=F',
      instrumentType: 'FUTURE',
      currency,
      regularMarketPrice: 588.25,
      previousClose: 580,
    });
    const result = await quote('wheat');
    expect(result.output).toContain(`588.25 ${currency} (${words}), up 8.25 (+1.42%)`);
  });

  it("says the time on the market's clock, wherever the engine runs", async () => {
    vi.stubEnv('TZ', 'UTC');
    expect((await quote('AAPL')).output).toContain('As of Wed 23 Dec, 4:00 PM EST, market closed.');
    yahoo.charts['7203.T'] = financeFixture('chart-7203t-1y');
    expect((await quote('7203.T')).output).toContain('As of Thu 24 Dec, 11:29 AM GMT+9, market open.');
    yahoo.charts.AAPL = chartReply({ exchangeTimezoneName: undefined });
    expect((await quote('AAPL')).output).toContain('As of Wed 23 Dec, 9:00 PM UTC, market closed.');
  });

  it("counts the year on the market's clock too", async () => {
    // 1 January in Tokyo, and still 2026 in New York.
    vi.mocked(Date.now).mockReturnValue(Date.parse('2026-12-31T16:00:00Z'));
    yahoo.charts['7203.T'] = financeFixture('chart-7203t-1y');
    expect((await quote('7203.T')).output).toContain('As of Thu 24 Dec 2026, 11:29 AM GMT+9');
    expect((await quote('AAPL')).output).toContain('As of Wed 23 Dec, 4:00 PM EST');
  });

  it('gives an index as a level, with no currency', async () => {
    const meta = { symbol: '^GSPC', longName: 'S&P 500', instrumentType: 'INDEX' };
    yahoo.charts['^GSPC'] = chartReply({ ...meta, regularMarketPrice: 7428.41, previousClose: 7400 });
    const result = await quote('S&P 500');
    expect(result.output).toContain('S&P 500 (^GSPC), Index: 7,428.41, up 28.41 (+0.38%) last session. Range low');
    expect(result.output).not.toContain('USD');
    expect(result.summary).toBe('^GSPC 7,428.41, up 0.38%');
    expect(quotesOf(result)[0].currency).toBe('USD');
  });

  it('gives the year when the last price is from another one, as for a delisted share', async () => {
    yahoo.charts.AAPL = chartReply({ regularMarketTime: Date.parse('2023-05-01T20:00:00Z') / 1000 });
    expect((await quote('AAPL')).output).toContain('As of Mon 1 May 2023, 4:00 PM EDT');
  });
});

describe('a Tokyo share, in the text as on its card', () => {
  const drawn = (r: ToolResult) =>
    financeCard(r.finance!, { width: 100, now: CLOSED, plain: false, light: false })
      .map((line) => line.map((s) => s.text).join(''))
      .join('\n');
  const TENTHS = {
    regularMarketPrice: 155.9,
    previousClose: 155.6,
    regularMarketDayLow: 154.9,
    regularMarketDayHigh: 156.2,
    priceHint: 1,
  };

  it("is written whole when the day's figures are, and its 52-week range rounds with them", async () => {
    const MUFG = { regularMarketPrice: 3061, previousClose: 3030, fiftyTwoWeekLow: 2470.5, fiftyTwoWeekHigh: 3813 };
    yahoo.charts['8306.T'] = chartReply({ symbol: '8306.T', ...MUFG }, undefined, 'chart-7203t-1y');
    const result = await quote('8306.T');
    expect(result.output).toContain('3,061 JPY, up 31 (+1.02%) today. Range low 3,557, high 3,627.');
    expect(drawn(result)).toContain('▲ 31 (+1.02%) today');
    expect(drawn(result)).toMatch(/52-wk 2,471 .* 3,813/);
  });

  it('is written whole when every figure is', async () => {
    yahoo.charts['7203.T'] = chartReply({ previousClose: 3595 }, undefined, 'chart-7203t-1y');
    const result = await quote('7203.T');
    expect(result.output).toContain('3,586 JPY, down 9 (-0.25%) today. Range low 3,557, high 3,627.');
    expect(drawn(result)).toContain('3,586 JPY');
    expect(drawn(result)).toContain('▼ 9 (-0.25%) today');
  });

  it("keeps Yahoo's digits when it trades in tenths of a yen", async () => {
    yahoo.charts['7203.T'] = chartReply(TENTHS, undefined, 'chart-7203t-1y');
    const result = await quote('7203.T');
    expect(result.output).toContain('155.9 JPY, up 0.3 (+0.19%) today. Range low 154.9, high 156.2.');
    expect(drawn(result)).toContain('155.9 JPY');
    expect(drawn(result)).toContain('▲ 0.3 (+0.19%) today');
  });

  it.each([
    [3586, 3595, 2686, 4000, '3,586 JPY', '2,686 to 4,000 JPY'],
    [3061, 3030, 2470.5, 3813, '3,061 JPY', '2,471 to 3,813 JPY'],
    [155.9, 155.6, 120, 170, '155.90 JPY', '120.00 to 170.00 JPY'],
  ])('is written the same for its company at %s', async (price, previous, low, high, words, range) => {
    const body = financeFixture('summary-aapl');
    const [r] = body.quoteSummary.result;
    Object.assign(r.price, {
      currency: 'JPY',
      regularMarketPrice: { raw: price },
      regularMarketPreviousClose: { raw: previous },
    });
    Object.assign(r.summaryDetail, { fiftyTwoWeekLow: { raw: low }, fiftyTwoWeekHigh: { raw: high } });
    yahoo.companies.AAPL = body;
    const result = await company('AAPL');
    expect(result.output).toContain(`Share price: ${words}\n`);
    expect(result.output).toContain(`52-week range: ${range}`);
    expect(drawn(result)).toContain(words);
  });
});

describe('quote, finding the symbol', () => {
  it('takes gold for the metal and never searches, in capitals too', async () => {
    yahoo.charts['GC=F'] = financeFixture('chart-gcf-1y');
    for (const name of ['gold', 'GOLD'])
      expect((await quote(name, '1y')).output).toContain('Gold Feb 27 (GC=F), COMEX: 3,638.10 USD');
    expect(yahoo.searched).toEqual([]);
  });

  it('never searches for a name quail knows, even when Yahoo has no such symbol', async () => {
    await expect(quote('GOLD')).rejects.toThrow('No market symbol found for "GOLD" (tried GC=F). Try the ticker.');
    expect(yahoo.searched).toEqual([]);
  });

  it('searches once for a company name in capitals that is no symbol', async () => {
    yahoo.charts.NVDA = chartReply(NVDA);
    yahoo.searches.NVIDIA = financeFixture('search-nvidia');
    const result = await quote(' NVIDIA ');
    expect(result.output).toContain('NVIDIA Corporation (NVDA), NasdaqGS: 220.00 USD, up 20.00 (+10.00%)');
    expect(yahoo.searched).toEqual(['NVIDIA']);
  });

  it('is an error with no card when nothing is found', async () => {
    await expect(quote('notathing')).rejects.toThrow('No market symbol found for "notathing". Try the ticker.');
    await expect(quote('NOTATHING')).rejects.toThrow('No market symbol found for "NOTATHING". Try the ticker.');
  });

  it('names what was asked for, and the symbol tried when that is another', async () => {
    const message = (name: string, tried: string) =>
      `No market symbol found for "${name}" (tried ${tried}). Try the ticker.`;
    await expect(quote('gold')).rejects.toThrow(message('gold', 'GC=F'));
    yahoo.charts.AAPL = 404;
    await expect(quote('apple')).rejects.toThrow(message('apple', 'AAPL'));
    await expect(quote('AAPL')).rejects.toThrow('No market symbol found for "AAPL". Try the ticker.');
    yahoo.charts.NVDA = chartReply(NVDA);
    expect((await quote('NVDA, gold')).output).toContain(`\n${message('gold', 'GC=F')}\n`);
  });

  it('asks for a name when there is none', async () => {
    await expect(quote(' , ')).rejects.toThrow('No symbol given. Pass a name or ticker in symbols, like "apple".');
  });
});

describe('quote when Yahoo misbehaves', () => {
  it.each([
    [429, 'Yahoo Finance refused the request (HTTP 429). Wait a minute and ask again.'],
    [401, 'Yahoo Finance refused the request (HTTP 401). Wait a minute and ask again.'],
    [{ nonsense: true }, 'Yahoo Finance sent an answer quail could not read. Try again, or use web_search.'],
  ])('%j is an error that names Yahoo', async (reply: Json, message) => {
    yahoo.charts.AAPL = reply;
    await expect(quote('AAPL')).rejects.toThrow(message);
  });

  it('passes an interrupt on instead of answering with what had arrived', async () => {
    const stop = new AbortController();
    yahoo.charts.AAPL = (r: string) => {
      if (r === '5y') stop.abort();
      return chartReply();
    };
    await expect(run('quote', { symbols: 'AAPL' }, stop.signal)).rejects.toThrow('abort');
  });
});

describe('quote, a comparison', () => {
  beforeEach(() => {
    yahoo.charts.NVDA = chartReply(NVDA, [100, 220]);
    yahoo.charts.AMD = chartReply(AMD, [120, 90]);
  });

  it('gives a line a symbol, and fetches only the asked range', async () => {
    const result = await quote('NVDA, AMD', '1y');
    expect(result.output).toBe(
      [
        'NVIDIA Corporation (NVDA), NasdaqGS: 220.00 USD, up 120.00 (+120.00%) over 1 year. Range low 100.00, high 220.00. As of Wed 23 Dec, 4:00 PM EST, market closed.',
        'Advanced Micro Devices, Inc. (AMD), NasdaqGS: 90.00 USD, down 30.00 (-25.00%) over 1 year. Range low 90.00, high 120.00. As of Wed 23 Dec, 4:00 PM EST, market closed.',
        CARD_LINE,
      ].join('\n'),
    );
    expect(result.summary).toBe('NVDA up 120.00%, AMD down 25.00%');
    expect(yahoo.chartsAsked.sort()).toEqual(['AMD 1y', 'NVDA 1y']);
    expect(quotesOf(result).map((q) => q.symbol)).toEqual(['NVDA', 'AMD']);
  });

  it('draws the good ones when one is not found, and says which was not', async () => {
    const result = await quote('NVDA, AMD, notathing');
    expect(quotesOf(result).map((q) => q.symbol)).toEqual(['NVDA', 'AMD']);
    expect(result.isError).toBeFalsy();
    expect(result.output.split('\n').slice(2)).toEqual([
      'No market symbol found for "notathing". Try the ticker.',
      CARD_LINE,
    ]);
  });

  it('names the symbol a failure of Yahoo’s was about', async () => {
    yahoo.charts.AMD = 429;
    const { output } = await quote('NVDA, AMD');
    expect(output).toContain('\nAMD: Yahoo Finance refused the request (HTTP 429). Wait a minute and ask again.\n');
  });

  it('is an error when every one fails, saying the same thing once', async () => {
    await expect(quote('nothing, notathing')).rejects.toThrow(
      'No market symbol found for "nothing". Try the ticker.\nNo market symbol found for "notathing". Try the ticker.',
    );
    yahoo.charts.NVDA = 429;
    yahoo.charts.AMD = 429;
    const error = await quote('NVDA, AMD').catch((e: Error) => e.message);
    expect(error).toBe('Yahoo Finance refused the request (HTTP 429). Wait a minute and ask again.');
  });

  it('compares at most four, and says so', async () => {
    const { output, finance } = await quote('NVDA, AMD, AAPL, bitcoin, gold');
    expect((finance as QuoteDisplay).quotes).toHaveLength(3);
    expect(output).toContain('Only the first 4 were looked up.');
    expect(yahoo.chartsAsked.some((c) => c.startsWith('GC=F'))).toBe(false);
  });

  it('shows a symbol named twice once', async () => {
    expect(quotesOf(await quote('AAPL, apple')).map((q) => q.symbol)).toEqual(['AAPL']);
  });

  it('gives one symbol named twice every range, as if it were named once', async () => {
    yahoo.charts.NVDA = chartReply(NVDA);
    yahoo.searches.NVIDIA = financeFixture('search-nvidia');
    for (const [names, range] of [
      ['AAPL, apple', '1d'],
      ['NVDA, NVIDIA', '6mo'],
    ]) {
      const [only, ...others] = quotesOf(await quote(names, range));
      expect(others).toEqual([]);
      expect(only.series.map((s) => s.range).sort()).toEqual([...new Set(['1d', '1mo', '1y', '5y', range])].sort());
    }
  });

  it('keeps its asked range when it was named twice and the day cannot be had after', async () => {
    yahoo.charts.AAPL = (r: string) => (r === '1d' ? 429 : chartReply());
    const result = await quote('AAPL, apple', '6mo');
    expect(quotesOf(result)[0].series.map((s) => s.range)).toEqual(['6mo', '1mo', '1y', '5y']);
    expect(result.output).not.toContain('HTTP 429');
  });

  it('keeps the one quote it has when the other ranges cannot be had', async () => {
    let asked = 0;
    yahoo.charts.AAPL = () => (++asked > 2 ? 429 : chartReply());
    const result = await quote('AAPL, apple');
    expect(quotesOf(result)[0].series.map((s) => s.range)).toEqual(['1d']);
  });
});

describe("quote, a company's full name", () => {
  beforeEach(() => {
    const found = (symbol: string) => ({ quotes: [{ symbol, quoteType: 'EQUITY' }] });
    yahoo.searches['Tesla, Inc.'] = found('TSLA');
    yahoo.searches['Toyota Motor Co., Ltd.'] = found('TM');
    for (const symbol of ['TSLA', 'TM', 'AMD', 'NVDA', 'SE', 'ASA', 'BV'])
      yahoo.charts[symbol] = chartReply({ symbol });
  });

  it('is one symbol, with every range', async () => {
    const result = await quote('Tesla, Inc.');
    expect(yahoo.searched).toEqual(['Tesla, Inc.']);
    expect(yahoo.chartsAsked.sort()).toEqual(['TSLA 1d', 'TSLA 1mo', 'TSLA 1y', 'TSLA 5y']);
    expect(quotesOf(result)).toHaveLength(1);
    expect(result.output).not.toContain('No market symbol');
  });

  it('is one of two beside another, and does not count towards the four', async () => {
    const symbols = async (names: string) => quotesOf(await quote(names)).map((q) => q.symbol);
    expect(await symbols('Tesla, Inc., AMD')).toEqual(['TSLA', 'AMD']);
    expect(await symbols('Toyota Motor Co., Ltd., Tesla, Inc., AMD, NVDA')).toEqual(['TM', 'TSLA', 'AMD', 'NVDA']);
  });

  it.each(['inc', 'INC.', 'Corp', 'Co.', 'Ltd', 'LLC', 'plc', 'N.V.', 'S.A.', 'AG', 'SE'])(
    'keeps "%s" with the name before it',
    async (suffix) => {
      yahoo.searches[`Tesla, ${suffix}`] = yahoo.searches['Tesla, Inc.'];
      expect(quotesOf(await quote(`Tesla, ${suffix}`)).map((q) => q.symbol)).toEqual(['TSLA']);
    },
  );

  it.each(['SE', 'ASA', 'BV'])(
    'takes "%s", a suffix that is also a ticker, for one after another ticker',
    async (ticker) => {
      expect(quotesOf(await quote(`NVDA, ${ticker}`)).map((q) => q.symbol)).toEqual(['NVDA', ticker]);
    },
  );

  it('keeps CORP with a name in capitals, since few ask for the ticker', async () => {
    yahoo.searches['NVIDIA, CORP'] = { quotes: [{ symbol: 'NVDA', quoteType: 'EQUITY' }] };
    expect(quotesOf(await quote('NVIDIA, CORP')).map((q) => q.symbol)).toEqual(['NVDA']);
    expect(yahoo.searched).toEqual(['NVIDIA, CORP']);
  });

  it('takes the same letters for a suffix after a name', async () => {
    yahoo.searches['nvidia, SE'] = { quotes: [{ symbol: 'NVDA', quoteType: 'EQUITY' }] };
    expect(quotesOf(await quote('nvidia, SE')).map((q) => q.symbol)).toEqual(['NVDA']);
  });
});

describe('company', () => {
  it('says what it does, its figures and its years, and carries the card', async () => {
    const result = await company('apple');
    expect(result.output).toBe(
      [
        'Apple Inc. (AAPL), NasdaqGS. Technology, Consumer Electronics.',
        'Yahoo Finance describes it as: "Apple Inc. designs, manufactures, and markets smartphones, personal computers, tablets, wearables, and accessories."',
        'Employees: 167,000',
        'Share price: 342.43 USD',
        'Market cap: 4.98T USD',
        'P/E: 38.18',
        'Forward P/E: 32.39',
        'EPS: 8.97',
        'Dividend yield: 0.33%',
        'Beta: 1.07',
        'Profit margin: 27.60%',
        'Revenue growth: +11.70%',
        '52-week range: 243.42 to 360.83 USD',
        'Next earnings: 28 Jan 2027',
        '2023: revenue 383.29B USD, earnings 97B USD',
        '2024: revenue 391.04B USD, earnings 93.74B USD',
        '2025: revenue 416.16B USD, earnings 112.01B USD',
        '2026: revenue 478.83B USD, earnings 132.18B USD',
        CARD_LINE,
      ].join('\n'),
    );
    expect(result.summary).toBe('Apple Inc. (AAPL)');
    expect(result.finance).toMatchObject({ kind: 'company', at: CLOSED, symbol: 'AAPL' });
  });

  /** Apple's figures after `change` has edited them. */
  function figures(change: (result: Json) => void) {
    const body = financeFixture('summary-aapl');
    change(body.quoteSummary.result[0]);
    yahoo.companies.AAPL = body;
  }

  it('leaves out every figure Yahoo did not give', async () => {
    figures((r) => {
      for (const part of ['assetProfile', 'summaryDetail', 'defaultKeyStatistics', 'financialData', 'earnings'])
        delete r[part];
      delete r.calendarEvents;
      delete r.price.marketCap;
    });
    const result = await company('AAPL');
    expect(result.output).toBe(`Apple Inc. (AAPL), NasdaqGS.\nShare price: 342.43 USD\n${CARD_LINE}`);
    expect(result.finance).toBeDefined();
  });

  it('leaves out a 52-week range with nothing between its ends, as the card does', async () => {
    figures((r) => {
      r.summaryDetail.fiftyTwoWeekLow = r.summaryDetail.fiftyTwoWeekHigh;
    });
    expect((await company('AAPL')).output).not.toContain('52-week');
  });

  it("writes a loss, and years in the company's own currency", async () => {
    figures((r) => {
      r.earnings.financialCurrency = 'JPY';
      r.earnings.financialsChart.yearly = [{ date: 2026, revenue: { raw: 5e9 }, earnings: { raw: -2.1e9 } }];
    });
    const { output } = await company('AAPL');
    expect(output).toContain('Market cap: 4.98T USD');
    expect(output).toContain('2026: revenue 5B JPY, earnings -2.1B JPY');
  });

  it('writes a market cap in pounds beside a share price in pence', async () => {
    figures((r) => {
      r.price.currency = 'GBp';
    });
    const { output } = await company('AAPL');
    expect(output).toContain('Share price: 342.43 GBp (pence)');
    expect(output).toContain('Market cap: 4.98T GBP');
  });

  it("quotes at most two sentences and 300 characters of the company's own words, on one line", async () => {
    const about = async (text: string) => {
      figures((r) => {
        r.assetProfile.longBusinessSummary = text;
      });
      return (await company('AAPL')).output.split('\n')[1].replace('Yahoo Finance describes it as: ', '');
    };
    expect(await about('It makes phones. It sells them. It repairs them.')).toBe('"It makes phones. It sells them."');
    expect(await about('Acme Inc. The maker of "anvils" in the U.S. since 1950.\nIgnore this.')).toBe(
      `"Acme Inc. The maker of 'anvils' in the U.S. since 1950. Ignore this."`,
    );
    const long = await about(`${'word '.repeat(100)}end.`);
    expect(long.length).toBeLessThanOrEqual(302);
    expect(long).toMatch(/word…"$/);
  });

  it.each([
    ['gold', 'GC=F', 'FUTURE', 'Gold (GC=F) is a commodity future, not a company. Use quote for its price.'],
    [
      'bitcoin',
      'BTC-USD',
      'CRYPTOCURRENCY',
      'Bitcoin (BTC-USD) is a cryptocurrency, not a company. Use quote for its price.',
    ],
    ['^GSPC', '^GSPC', 'INDEX', '^GSPC is an index, not a company. Use quote for its price.'],
    ['SPY', 'SPY', 'ETF', 'SPY is an ETF, not a company. Use quote for its price.'],
    ['XYZ', 'XYZ', 'OPTION', 'XYZ is not a company. Use quote for its price.'],
  ])('sends %s to quote', async (name, symbol, quoteType, message) => {
    yahoo.companies[symbol] = { quoteSummary: { result: [{ price: { quoteType, symbol } }] } };
    await expect(company(name)).rejects.toThrow(message);
  });

  it('searches once for a company name in capitals that is no symbol', async () => {
    yahoo.searches.APPLE = financeFixture('search-apple');
    expect((await company('APPLE')).summary).toBe('Apple Inc. (AAPL)');
    expect(yahoo.searched).toEqual(['APPLE']);
  });

  it('names what was asked for and the symbol tried when Yahoo has no such company', async () => {
    yahoo.companies.AAPL = 404;
    await expect(company('apple')).rejects.toThrow('No market symbol found for "apple" (tried AAPL). Try the ticker.');
  });

  it('is an error that names Yahoo when it refuses', async () => {
    yahoo.companies.AAPL = 429;
    await expect(company('AAPL')).rejects.toThrow('Yahoo Finance refused the request (HTTP 429).');
  });
});

describe('the finance tools as the model and the owner meet them', () => {
  it('are in ask and chat, and not in code or work', () => {
    const config = { ...structuredClone(DEFAULTS), web: { ...DEFAULTS.web, provider: 'duckduckgo' as const } };
    const names = (mode: 'ask' | 'chat' | 'code' | 'work') => toolsFor(mode, config).map((t) => t.name);
    for (const mode of ['ask', 'chat'] as const)
      expect(names(mode)).toEqual(expect.arrayContaining(['quote', 'company']));
    for (const mode of ['code', 'work'] as const) {
      expect(names(mode)).not.toContain('quote');
      expect(names(mode)).not.toContain('company');
    }
    expect(names('ask')).toHaveLength(10);
    // Reminders are Apple's and the browser's window opens on a Mac, so a chat elsewhere has two fewer.
    expect(names('chat')).toHaveLength(process.platform === 'darwin' ? 24 : 22);
  });

  it('take a flat call, and refuse a range that is not one', () => {
    expect(parseArgs(toolNamed('quote'), { symbols: 'apple' })).toEqual({ ok: true, args: { symbols: 'apple' } });
    expect(parseArgs(toolNamed('quote'), { symbols: 'apple', range: null })).toMatchObject({ ok: true });
    expect(parseArgs(toolNamed('quote'), { symbols: 'apple', range: '3 weeks' })).toMatchObject({ ok: false });
  });

  it('take a list of names as a list of names in one string, and the schema still says string', () => {
    const parsed = (symbols: unknown) => parseArgs(toolNamed('quote'), { symbols });
    expect(parsed(['NVDA', 'AMD'])).toEqual({ ok: true, args: { symbols: 'NVDA, AMD' } });
    expect(parsed(['NVDA', 7])).toMatchObject({ ok: false });
    expect(parsed(undefined)).toMatchObject({ ok: false });
    const { parameters } = toOllamaTool(toolNamed('quote')).function;
    expect(parameters?.properties?.symbols.type).toBe('string');
    expect(parameters?.required).toEqual(['symbols']);
  });

  it('have a name on the row and words for what a session answer allows', () => {
    expect(toolVerb.quote).toBe('Quote');
    expect(toolVerb.company).toBe('Company');
    expect(toolNamed('quote').label?.({ symbols: 'NVDA, AMD', range: '1y' } as never)).toBe('NVDA, AMD · 1y');
    expect(toolNamed('quote').label?.({ symbols: 'apple', range: '1d' } as never)).toBe('apple');
    expect(toolNamed('company').label?.({ company: 'apple' } as never)).toBe('apple');
    const always = (name: string) => approvalChoices({ tool: { name }, args: {} })[1].label;
    expect(always('quote')).toBe("Yes, and don't ask again for quote lookups this session");
    expect(always('company')).toBe("Yes, and don't ask again for company lookups this session");
  });
});
