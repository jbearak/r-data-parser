// Numbers as text the way C, and so R, writes them.

/**
 * `write(digits)`, a number written with that many digits after the point, but
 * with a last digit rounded from exactly a half made even, as C rounds and
 * JavaScript, which rounds up, does not.
 */
function halfToEven(write: (digits: number) => string, digits: number): string {
    const [rounded, exponent = ''] = write(digits).split('e');
    if (Number(rounded[rounded.length - 1]) % 2 === 0) return write(digits);
    // A double as near to a half as this many digits is one.
    const [more, moreExponent = ''] = write(Math.min(100, digits + 30)).split('e');
    // 9.5 made 1e+1 is even already: 10, not 9.
    if (moreExponent !== exponent) return write(digits);
    const point = more.indexOf('.');
    if (!/^50*$/u.test(more.slice(point + 1 + digits))) return write(digits);
    return more.slice(0, digits === 0 ? point : point + 1 + digits) + (exponent === '' ? '' : `e${exponent}`);
}

function notFinite(value: number): string {
    return Number.isNaN(value) ? 'NaN' : value > 0 ? 'Inf' : '-Inf';
}

const sign = (value: number) => (value < 0 || Object.is(value, -0) ? '-' : '');

/** C's `%.<decimals>e`, with R's names for what is not finite: `1.50e+00`. At most 70 decimals. */
export function formatExponential(value: number, decimals: number): string {
    if (!Number.isFinite(value)) return notFinite(value);
    const [digits, exponent] = halfToEven((count) => Math.abs(value).toExponential(count), decimals).split('e');
    const size = String(Math.abs(Number(exponent))).padStart(2, '0');
    return `${sign(value)}${digits}e${exponent.startsWith('-') ? '-' : '+'}${size}`;
}

/** C's `%.<decimals>f`, with R's names for what is not finite: `1.50`. */
export function formatFixed(value: number, decimals: number): string {
    if (!Number.isFinite(value)) return notFinite(value);
    const size = Math.abs(value);
    // From 1e21, toFixed() writes an exponent.
    if (size >= 1e21) return `${sign(value)}${BigInt(size)}${decimals > 0 ? `.${'0'.repeat(decimals)}` : ''}`;
    // Past 70, halfToEven() cannot see enough digits after them.
    if (decimals <= 70) return sign(value) + halfToEven((count) => size.toFixed(count), decimals);
    return sign(value) + manyDecimals(size, decimals);
}

/** As toFixed(), for more decimals than it writes. */
function manyDecimals(size: number, decimals: number): string {
    // `size` is a whole number of 2 ** -shift, no more than a double has.
    const view = new DataView(new ArrayBuffer(8));
    view.setFloat64(0, size);
    const bits = view.getBigUint64(0);
    const power = Number(bits >> 52n);
    const fraction = bits & 0xfffffffffffffn;
    const [whole, shift] = power === 0 ? [fraction, 1074] : [fraction | 0x10000000000000n, 1075 - power];
    const scaled = whole * 10n ** BigInt(decimals);
    const divisor = 2n ** BigInt(Math.max(0, shift));
    let rounded = shift > 0 ? scaled / divisor : scaled * 2n ** BigInt(-shift);
    const twice = shift > 0 ? scaled % divisor * 2n : 0n;
    if (twice > divisor || (twice === divisor && rounded % 2n === 1n)) rounded++;
    const digits = String(rounded).padStart(decimals + 1, '0');
    return `${digits.slice(0, -decimals)}.${digits.slice(-decimals)}`;
}

/** C's `%.<digits>g`, with R's names for what is not finite: `1.5`, `1e+22`. */
export function formatG(value: number, digits: number): string {
    if (!Number.isFinite(value)) return notFinite(value);
    const [mantissa, exponentText] = formatExponential(value, Math.max(1, digits) - 1).split('e');
    const exponent = Number(exponentText);
    if (exponent < -4 || exponent >= Math.max(1, digits)) return `${withoutZeros(mantissa)}e${exponentText}`;
    return withoutZeros(formatFixed(value, Math.max(1, digits) - 1 - exponent));
}

function withoutZeros(text: string): string {
    return text.includes('.') ? text.replace(/\.?0+$/u, '') : text;
}

/** R's `as.character()` of a number: up to 15 significant digits, and an exponent when that is shorter. */
export function numberText(value: number, scipen = 0): string {
    if (!Number.isFinite(value)) return notFinite(value);
    if (value === 0) return '0';
    const [digits, exponentText] = formatExponential(value, 14).split('e');
    const mantissa = withoutZeros(digits);
    const scientific = `${mantissa}e${exponentText}`;
    const significant = mantissa.replace(/[-.]/gu, '').length;
    const fixed = formatFixed(value, Math.max(0, significant - 1 - Number(exponentText)));
    return fixed.length <= scientific.length + scipen ? fixed : scientific;
}
