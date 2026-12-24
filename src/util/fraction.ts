/**
 * Arithmetic for the calculate tool: exact fractions of whole numbers for as long as the calculation allows, then
 * doubles. A double holds about 16 digits and can't hold 0.1, so 2^64 and 0.3 - 0.1 * 3 come out wrong in it (#367).
 */

/** An exact number in lowest terms, with a positive `d`. */
interface Fraction {
  readonly n: bigint;
  readonly d: bigint;
}

/** An exact fraction, or a double for a result that has none (a root, a sine) or is too long to keep exactly. */
export type Value = Fraction | number;

/** The longest numerator or denominator kept exactly: past it 9^9^9 would run for ever. A double reaches 2^1024 too. */
const MAX_BITS = 1024;

const magnitude = (n: bigint) => (n < 0n ? -n : n);
/** The bits of `n`, rounded up to the next four. */
const bits = (n: bigint) => magnitude(n).toString(16).length * 4;
const gcd = (a: bigint, b: bigint): bigint => (b === 0n ? magnitude(a) : gcd(b, a % b));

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
export const multiply = (a: Value, b: Value) =>
  combine(
    a,
    b,
    (x, y) => ratio(x.n * y.n, x.d * y.d),
    (x, y) => x * y,
  );
/** a / b for a `b` that isn't 0. */
export const divide = (a: Value, b: Value) =>
  combine(
    a,
    b,
    (x, y) => ratio(x.n * y.d, x.d * y.n),
    (x, y) => x / y,
  );
/** What is left of a / b, with the sign of `a`, for a `b` that isn't 0. */
export const remainder = (a: Value, b: Value) =>
  combine(
    a,
    b,
    (x, y) => ratio((x.n * y.d) % (y.n * x.d), x.d * y.d),
    (x, y) => x % y,
  );
export const lessThan = (a: Value, b: Value) => {
  const difference = add(a, negate(b));
  return typeof difference === 'number' ? difference < 0 : difference.n < 0n;
};

/** a to the power `b`, exact for a whole `b`; not for 0 to a negative power. */
export const power = (a: Value, b: Value) =>
  combine(
    a,
    b,
    (x, y) => {
      const times = magnitude(y.n);
      if (y.d !== 1n || BigInt(Math.max(bits(x.n), bits(x.d))) * times > MAX_BITS) return toNumber(x) ** toNumber(y);
      const [n, d] = [x.n ** times, x.d ** times];
      return y.n < 0n ? ratio(d, n) : ratio(n, d);
    },
    (x, y) => x ** y,
  );

export function floor(v: Value): Value {
  if (typeof v === 'number') return Math.floor(v);
  return ratio((v.n - (((v.n % v.d) + v.d) % v.d)) / v.d);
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
function exactDecimal(v: Fraction): string | undefined {
  let places = 1;
  while (places < FRACTION_DIGITS && 10n ** BigInt(places) % v.d !== 0n) places++;
  const text = withPlaces(v, places);
  if (10n ** BigInt(places) % v.d === 0n && text.replace(/\D/g, '').length <= FRACTION_DIGITS) return text;
  return Math.abs(toNumber(v)) >= 1e6 ? withPlaces(v, 6) : undefined;
}

/**
 * `= 0.3`, or `≈ 5.18470552859e+21` when not even the whole part is exact. A double is rounded to twelve digits, which
 * hides the noise in its last ones, or to fifteen when its whole part is long, so that cents survive.
 */
export function showResult(v: Value): string {
  const size = Math.abs(toNumber(v));
  if (typeof v !== 'number') {
    if (v.d === 1n && String(magnitude(v.n)).length <= WHOLE_DIGITS) return `= ${v.n}`;
    const decimal = v.d !== 1n && size >= 1e-6 ? exactDecimal(v) : undefined;
    if (decimal) return `= ${decimal}`;
  }
  if (size >= 1e15) return `≈ ${Number(toNumber(v).toPrecision(12)).toExponential()}`;
  return `= ${Number(toNumber(v).toPrecision(size >= 1e6 ? 15 : 12))}`;
}
