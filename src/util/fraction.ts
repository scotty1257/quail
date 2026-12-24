/**
 * Arithmetic for the calculate tool: exact fractions of whole numbers for as long as the calculation allows, then
 * doubles. A double holds about 16 digits and can't hold 0.1, so 2^64 and 0.3 - 0.1 * 3 come out wrong in it (#367).
 * That is why a double always counts as approximate here, and a function whose result is exact gives a fraction.
 */

/** An exact number in lowest terms, with a positive `d`. */
interface Fraction {
  readonly n: bigint;
  readonly d: bigint;
}

/** An exact fraction, or a double for a result that has none (a root, a sine) or is too long to keep exactly. */
export type Value = Fraction | number;

/** The longest numerator or denominator kept exactly: past it 9^9^9 would run for ever. */
const MAX_BITS = 4096;

const magnitude = (n: bigint) => (n < 0n ? -n : n);
const bits = (n: bigint) => magnitude(n).toString(2).length;

function gcd(a: bigint, b: bigint): bigint {
  while (b !== 0n) [a, b] = [b, a % b];
  return magnitude(a);
}

/** `v` as a double, from the leading 64 bits of each part, since the whole of one can be past what a double reaches. */
export function toNumber(v: Value): number {
  if (typeof v === 'number') return v;
  const [cutN, cutD] = [Math.max(0, bits(v.n) - 64), Math.max(0, bits(v.d) - 64)];
  return (Number(v.n >> BigInt(cutN)) / Number(v.d >> BigInt(cutD))) * 2 ** (cutN - cutD);
}

/** n / d for a `d` that isn't 0. */
function ratio(n: bigint, d = 1n): Value {
  const by = d < 0n ? -gcd(n, d) : gcd(n, d);
  const lowest = { n: n / by, d: d / by };
  return Math.max(bits(lowest.n), bits(lowest.d)) > MAX_BITS ? toNumber(lowest) : lowest;
}

/** Combines two values exactly when both are exact, else as doubles. */
function combine(
  a: Value,
  b: Value,
  exact: (a: Fraction, b: Fraction) => Value,
  double: (a: number, b: number) => number,
): Value {
  if (typeof a === 'number' || typeof b === 'number') return double(toNumber(a), toNumber(b));
  return exact(a, b);
}

/** A number as it is written, with a point and an exponent or without: `1234.5e3`. */
export function parseValue(text: string): Value {
  const [, whole, decimals = '', exponent = '0'] = /^(\d*)\.?(\d*)(?:e([+-]?\d+))?$/i.exec(text) ?? [];
  const shift = Number(exponent) - decimals.length;
  if (Math.abs(shift) > MAX_BITS) return Number(text);
  const digits = BigInt(whole + decimals);
  return shift < 0 ? ratio(digits, 10n ** BigInt(-shift)) : ratio(digits * 10n ** BigInt(shift));
}

/** The value of a text this file or JavaScript writes, which may have a minus. */
const readValue = (text: string) => (text.startsWith('-') ? negate(parseValue(text.slice(1))) : parseValue(text));

export const fromWhole = (n: bigint) => ratio(n);
export const isZero = (v: Value) => (typeof v === 'number' ? v === 0 : v.n === 0n);
export const negate = (v: Value): Value => (typeof v === 'number' ? -v : { n: -v.n, d: v.d });
export const add = (a: Value, b: Value) =>
  combine(
    a,
    b,
    (x, y) => ratio(x.n * y.d + y.n * x.d, x.d * y.d),
    (x, y) => x + y,
  );
/** An exact 0. A double of 0 may stand for a number too small for one. */
const isNothing = (v: Value) => typeof v !== 'number' && v.n === 0n;
/** Exact when a factor is an exact 0, whatever the other one was rounded to. */
export const multiply = (a: Value, b: Value): Value =>
  isNothing(a) || isNothing(b)
    ? ratio(0n)
    : combine(
        a,
        b,
        (x, y) => ratio(x.n * y.n, x.d * y.d),
        (x, y) => x * y,
      );
/** a / b for a `b` that isn't 0. */
export const divide = (a: Value, b: Value): Value =>
  isNothing(a)
    ? a
    : combine(
        a,
        b,
        (x, y) => ratio(x.n * y.d, x.d * y.n),
        (x, y) => x / y,
      );
/** What is left of a / b, with the sign of `a`, for a `b` that isn't 0. Meaningless unless `a` and a / b have units. */
export const remainder = (a: Value, b: Value) =>
  combine(
    a,
    b,
    (x, y) => ratio((x.n * y.d) % (y.n * x.d), x.d * y.d),
    (x, y) => x % y,
  );
export const lessThan = (a: Value, b: Value) =>
  typeof a === 'number' || typeof b === 'number' ? toNumber(a) < toNumber(b) : a.n * b.d < b.n * a.d;

/** Whether the digits before the point are known: a double past 2^53 holds only the leading ones. */
export const hasUnits = (v: Value) => typeof v !== 'number' || Math.abs(v) < 2 ** 53;

export const equal = (a: Value, b: Value) =>
  typeof a !== 'number' && typeof b !== 'number' && a.n === b.n && a.d === b.d;

/** a to the power `b`, exact for a whole `b` and for a root that is a short decimal; not for 0 to a negative power. */
export const power = (a: Value, b: Value): Value =>
  combine(
    a,
    b,
    (x, y) => {
      if (y.d !== 1n)
        return exactIf(toNumber(x) ** toNumber(y), (root) => equal(power(root, ratio(y.d)), power(x, ratio(y.n))));
      const times = magnitude(y.n);
      // The power has at least this many bits, so nothing much longer than MAX_BITS is ever worked out.
      if (BigInt(Math.max(bits(x.n), bits(x.d)) - 1) * times > MAX_BITS) return toNumber(x) ** toNumber(y);
      const [n, d] = [x.n ** times, x.d ** times];
      return y.n < 0n ? ratio(d, n) : ratio(n, d);
    },
    (x, y) => x ** y,
  );

/** The double `v` as an exact number when `check` confirms that it is one, as with the 4 of sqrt(16). */
export function exactIf(v: number, check: (exact: Value) => boolean): Value {
  if (!Number.isFinite(v)) return v;
  // log(1000, 10) comes out as 2.9999999999999996, so the number without the noise in its last digits is tried too.
  return [v, Number(v.toPrecision(12))].map((n) => readValue(String(n))).find(check) ?? v;
}

/**
 * How near a whole number a double can be and still be on the right side of it. sqrt(2) * sqrt(2) - 2 is 0 and comes out
 * as 4e-16, and the error of larger numbers that cancel is larger, so this is far more than the noise of one result.
 */
const WHOLE_MARGIN = 2 ** -20;

/**
 * The largest whole number that isn't above `v`. It is exact for a double too, unless the double has no units or is so
 * near a whole number that the error of a few calculations could have taken it to the other side.
 */
export function floor(v: Value): Value {
  if (typeof v !== 'number') return ratio((v.n - (((v.n % v.d) + v.d) % v.d)) / v.d);
  const isSure = hasUnits(v) && Math.abs(v - Math.round(v)) > Math.max(WHOLE_MARGIN, Math.abs(v) * 2 ** -40);
  return isSure ? ratio(BigInt(Math.floor(v))) : Math.floor(v);
}

/** The longest whole number written out in full. */
const WHOLE_DIGITS = 100;
/** The longest decimal fraction written out in full; a longer one is rounded. */
const FRACTION_DIGITS = 20;

/** An exact fraction with `places` decimals, rounded, without the zeros at its end. */
function withPlaces(v: Fraction, places: number): string {
  const scaled = (magnitude(v.n) * 10n ** BigInt(places) * 2n + v.d) / (v.d * 2n);
  const digits = String(scaled).padStart(places + 1, '0');
  const cut = digits.length - places;
  return `${v.n < 0n ? '-' : ''}${digits.slice(0, cut)}.${digits.slice(cut)}`.replace(/\.?0+$/, '');
}

/** An exact fraction as a decimal: in full when it is short enough, with six decimals when it is large. */
function decimalText(v: Fraction): string | undefined {
  let places = 1;
  while (places < FRACTION_DIGITS && 10n ** BigInt(places) % v.d !== 0n) places++;
  const text = withPlaces(v, places);
  if (10n ** BigInt(places) % v.d === 0n && text.replace(/\D/g, '').length <= FRACTION_DIGITS) return text;
  return Math.abs(toNumber(v)) >= 1e6 ? withPlaces(v, 6) : undefined;
}

/** The leading twelve digits with an exponent, `1.26765060023e+30`, also for a fraction past what a double reaches. */
function scientific(v: Value): string {
  // Shifting the point by about the number of its digits leaves a number a double can hold.
  const shift = typeof v === 'number' ? 0 : String(magnitude(v.n)).length - String(v.d).length;
  const by = 10n ** BigInt(Math.abs(shift));
  const near = typeof v === 'number' ? v : toNumber(shift < 0 ? { n: v.n * by, d: v.d } : { n: v.n, d: v.d * by });
  const [digits, exponent] = Number(near.toPrecision(12)).toExponential().split('e');
  const e = Number(exponent) + shift;
  return `${digits}e${e < 0 ? '-' : '+'}${Math.abs(e)}`;
}

/**
 * A value as text. A double is rounded to twelve digits, which hides the noise in its last ones, or to fifteen when its
 * whole part is long, so that cents survive.
 */
function valueText(v: Value): string {
  const size = Math.abs(toNumber(v));
  if (typeof v !== 'number') {
    if (String(magnitude(v.n) / v.d).length > WHOLE_DIGITS) return scientific(v);
    if (v.d === 1n) return String(v.n);
    const decimal = size >= 1e-6 ? decimalText(v) : undefined;
    if (decimal) return decimal;
  } else if (v === 0) return '0';
  if (size < 1e-6 || size >= 1e15) return scientific(v);
  return String(Number(toNumber(v).toPrecision(size >= 1e6 ? 15 : 12)));
}

/** `= 0.3` when the text is the very value, else `≈ 0.333333333333`. */
export function showResult(v: Value): string {
  const text = valueText(v);
  return `${equal(v, readValue(text)) ? '=' : '≈'} ${text}`;
}
