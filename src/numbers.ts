// Numbers as text the way C, and so R, writes them.

/**
 * `write(digits)`, a number written with that many digits after the point, but
 * with a last digit rounded from exactly a half made even, as C rounds and
 * JavaScript, which rounds up, does not.
 */
function halfToEven(write: (digits: number) => string, digits: number): string {
    const rounded = write(digits);
    if (lastDigit(rounded) % 2 === 0) return rounded;
    // From exactly a half, the next digit is a 5. Few are, and all the digits take longer to write.
    if (lastDigit(write(Math.min(100, digits + 1))) !== 5) return rounded;
    // A double as near to a half as this many digits is one.
    const [more, exponent = ''] = write(Math.min(100, digits + 30)).split('e');
    // 9.5 made 1e+1 is even already: 10, not 9.
    if (exponent !== (rounded.split('e')[1] ?? '')) return rounded;
    const point = more.indexOf('.');
    if (!/^50*$/u.test(more.slice(point + 1 + digits))) return rounded;
    return more.slice(0, digits === 0 ? point : point + 1 + digits) + (exponent === '' ? '' : `e${exponent}`);
}

/** The last digit before the exponent, if there is one. */
function lastDigit(text: string): number {
    const exponent = text.indexOf('e');
    return text.charCodeAt((exponent < 0 ? text.length : exponent) - 1) - 48;
}

function notFinite(value: number): string {
    return Number.isNaN(value) ? 'NaN' : value > 0 ? 'Inf' : '-Inf';
}

const sign = (value: number) => (value < 0 || Object.is(value, -0) ? '-' : '');

/** C's `%.<decimals>e`, with R's names for what is not finite: `1.50e+00`. At most 70 decimals. */
export function formatExponential(value: number, decimals: number): string {
    if (!Number.isFinite(value)) return notFinite(value);
    const text = sign(value) + halfToEven((count) => Math.abs(value).toExponential(count), decimals);
    // C writes two digits of an exponent at least.
    const last = text.length - 1;
    return text[last - 2] === 'e' ? `${text.slice(0, last)}0${text[last]}` : text;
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

/** C's `%.<digits>g`, with R's names for what is not finite: `1.5`, `1e+22`. At most 71 digits. */
export function formatG(value: number, digits: number): string {
    if (!Number.isFinite(value)) return notFinite(value);
    const count = Math.max(1, digits);
    const { mantissa, exponent, text } = parts(value, count);
    return exponent < -4 || exponent >= count ? text : inFull(mantissa, exponent);
}

/** A number to `count` significant digits, without the zeros they end in: `text` is `mantissa`, `e` and `exponent`. */
function parts(value: number, count: number): { mantissa: string; exponent: number; text: string } {
    const written = formatExponential(value, count - 1);
    const at = written.indexOf('e');
    let end = at;
    if (written.includes('.')) {
        while (written[end - 1] === '0') end--;
        if (written[end - 1] === '.') end--;
    }
    const mantissa = written.slice(0, end);
    return { mantissa, exponent: Number(written.slice(at + 1)), text: mantissa + written.slice(at) };
}

/** `mantissa` times ten to the `exponent`, written without one. */
function inFull(mantissa: string, exponent: number): string {
    if (exponent === 0) return mantissa;
    const minus = mantissa[0] === '-' ? '-' : '';
    const digits = mantissa[minus.length] + mantissa.slice(minus.length + 2);
    if (exponent < 0) return `${minus}0.${'0'.repeat(-1 - exponent)}${digits}`;
    const whole = exponent + 1;
    return minus + (digits.length > whole ? `${digits.slice(0, whole)}.${digits.slice(whole)}` : digits.padEnd(whole, '0'));
}

/** R's `as.character()` of a number: up to 15 significant digits, and an exponent when that is shorter. */
export function numberText(value: number, scipen = 0): string {
    if (!Number.isFinite(value)) return notFinite(value);
    if (value === 0) return '0';
    const { mantissa, exponent, text } = parts(value, 15);
    // A whole number of more digits than 15 is written with all of them.
    const fixed = exponent < 15 ? inFull(mantissa, exponent) : formatFixed(value, 0);
    return fixed.length <= text.length + scipen ? fixed : text;
}
