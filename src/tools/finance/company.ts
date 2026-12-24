import { z } from 'zod';
import {
  type AssetKind,
  buildCompanyDisplay,
  type CompanyDisplay,
  currencyDecimals,
  FINANCE_MAX_NAME,
  formatBig,
  formatPrice,
} from '../../interaction/finance';
import { plainLabel } from '../../interaction/plainline';
import { headText } from '../../util/text';
import { defineTool, traitsFor } from '../registry';
import { withSymbol } from './symbols';
import { currencyWords, FINANCE_CARD_LINE, majorCurrency, signedPercent } from './text';
import { fetchSummary, NotACompany } from './yahoo';

type Company = Omit<CompanyDisplay, 'kind' | 'at'>;

const ASSET_WORDS: Record<AssetKind, string> = {
  stock: 'a stock',
  etf: 'an ETF',
  fund: 'a fund',
  index: 'an index',
  future: 'a commodity future',
  currency: 'a currency pair',
  crypto: 'a cryptocurrency',
};

/** The error for something that has no company figures, which sends the model to the tool that has its price. */
function notACompany(asked: string, symbol: string, asset: AssetKind | undefined): Error {
  const name = plainLabel(asked, FINANCE_MAX_NAME);
  const what = name === symbol ? symbol : `${name[0].toUpperCase()}${name.slice(1)} (${symbol})`;
  const is = asset ? `${ASSET_WORDS[asset]}, not a company` : 'not a company';
  return new Error(`${what} is ${is}. Use quote for its price.`);
}

/** The most of a company's description the model reads: enough to say what it does. */
const ABOUT_MAX = 300;
/** Words that end in a dot without ending a sentence: "Apple Inc.", "U.S.", "J. Crew". */
const ABBREVIATION = /^(?:Inc|Corp|Co|Cos|Bros|Ltd|St|No|Mr|Dr|vs|(?:[A-Za-z]\.)*[A-Za-z])$/;

/** The first two sentences of a description, or one, within ABOUT_MAX; a longer first sentence is cut after a word. */
function firstSentences(text: string): string {
  const ends = [...text.matchAll(/(\S+)[.!?](?=\s|$)/g)]
    .filter((m) => !ABBREVIATION.test(m[1]))
    .map((m) => m.index + m[0].length);
  const end = ends.slice(0, 2).findLast((at) => at <= ABOUT_MAX);
  if (end !== undefined) return text.slice(0, end);
  if (text.length <= ABOUT_MAX) return text;
  const head = headText(text, ABOUT_MAX - 1);
  const lastSpace = head.lastIndexOf(' ');
  return `${lastSpace > 0 ? head.slice(0, lastSpace) : head}…`;
}

const percent = (fraction: number) => `${formatPrice(fraction * 100, 2)}%`;
const ratio = (n: number) => formatPrice(n, 2);

/** `2027-01-28` as `28 Jan 2027`. */
function dateWords(date: string): string {
  const month = new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short' });
  return `${Number(date.slice(8))} ${month} ${date.slice(0, 4)}`;
}

/** One line for each figure Yahoo gave, and none for one it did not. */
function factLines(d: Company): string[] {
  const { marketCap, pe, forwardPe, eps, dividendYield, beta, profitMargin, revenueGrowth, yearLow, yearHigh } =
    d.facts;
  const price = (n: number) => formatPrice(n, currencyDecimals(d.currency));
  const currency = currencyWords(d.currency);
  const line = (label: string, n: number | undefined, write: (n: number) => string) =>
    n === undefined ? [] : [`${label}: ${write(n)}`];
  return [
    `Share price: ${price(d.price)} ${currency}`,
    ...line('Market cap', marketCap, (n) => `${formatBig(n)} ${majorCurrency(d.currency)}`),
    ...line('P/E', pe, ratio),
    ...line('Forward P/E', forwardPe, ratio),
    ...line('EPS', eps, ratio),
    ...line('Dividend yield', dividendYield, percent),
    ...line('Beta', beta, ratio),
    ...line('Profit margin', profitMargin, percent),
    ...line('Revenue growth', revenueGrowth, (n) => signedPercent(n * 100)),
    ...(yearLow !== undefined && yearHigh !== undefined
      ? [`52-week range: ${price(yearLow)} to ${price(yearHigh)} ${currency}`]
      : []),
    ...(d.nextEarnings ? [`Next earnings: ${dateWords(d.nextEarnings)}`] : []),
  ];
}

/** What the model reads. The description is Yahoo's own words, so it is named as that and kept inside its quotes. */
function companyLines(d: Company): string[] {
  const field = [d.sector, d.industry].filter(Boolean).join(', ');
  const unit = d.financialCurrency ? ` ${d.financialCurrency}` : '';
  const about = d.summary && firstSentences(d.summary).replaceAll('"', "'");
  return [
    `${d.name} (${d.symbol}), ${d.exchange}.${field ? ` ${field}.` : ''}`,
    ...(about ? [`Yahoo Finance describes it as: "${about}"`] : []),
    ...(d.employees === undefined ? [] : [`Employees: ${formatPrice(d.employees, 0)}`]),
    ...factLines(d),
    ...d.years.map(
      (y) => `${y.label}: revenue ${formatBig(y.revenue)}${unit}, earnings ${formatBig(y.earnings)}${unit}`,
    ),
  ];
}

/** `company`: what a company does and its figures. */
export const companyTool = defineTool({
  name: 'company',
  description:
    'Facts about one company: what it does, market cap, P/E, revenue, earnings and the next earnings date. Pass the name as the user said it ("apple"): do not make up a ticker. For the price of a commodity, currency, crypto or index use quote.',
  schema: z.object({ company: z.string().describe('A company name or ticker: "apple" or "AAPL"') }),
  risk: 'network',
  traits: traitsFor({}),
  label: (a) => a.company,
  async run({ company }, ctx) {
    const figures = await withSymbol(company, ctx.signal, (symbol) =>
      fetchSummary(symbol, ctx.signal).catch((error: unknown) => {
        throw error instanceof NotACompany ? notACompany(company, symbol, error.asset) : error;
      }),
    );
    const finance = buildCompanyDisplay({ at: Date.now(), ...figures });
    const lines = companyLines(figures);
    if (finance) lines.push(FINANCE_CARD_LINE);
    return {
      output: lines.join('\n'),
      ...(finance ? { finance } : {}),
      summary: `${figures.name} (${figures.symbol})`,
    };
  },
});
