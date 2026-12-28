import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatExponential, formatFixed, formatG, numberText } from '../dist/index.js';

test('writes numbers as C does', () => {
    // A tie goes to the even digit, as 2.5 does and 2.675, just below its tie, need not.
    assert.deepEqual([0.5, 1.5, 2.5, -2.5].map((value) => formatFixed(value, 0)), ['0', '2', '2', '-2']);
    assert.equal(formatFixed(0.125, 2), '0.12');
    assert.equal(formatFixed(2.675, 2), '2.67');
    assert.equal(formatFixed(1e22, 1), '10000000000000000000000.0');
    assert.equal(formatFixed(5e-324, 324), `0.${'0'.repeat(323)}5`);
    assert.equal(formatFixed(9.99e-102, 101), `0.${'0'.repeat(100)}1`);
    assert.equal(formatFixed(2 ** -101, 100).slice(-8), '53320312');
    assert.equal(formatExponential(12345, 2), '1.23e+04');
    assert.deepEqual([95, 9.5, 85, 8.5].map((value) => formatExponential(value, 0)), ['1e+02', '1e+01', '8e+01', '8e+00']);
    assert.equal(formatG(95, 1), '1e+02');
    assert.equal(formatExponential(-1e-300, 1), '-1.0e-300');
    assert.deepEqual([1e-5, 0.0001, 100000, 1e15, 0.1, -0].map((value) => formatG(value, 15)), ['1e-05', '0.0001', '100000', '1e+15', '0.1', '-0']);
    assert.equal(formatG(0.1, 17), '0.10000000000000001');
    assert.equal(formatG(2 ** -144, 101), `${String(5n ** 144n).replace(/^./u, '$&.')}e-44`);
    // Exactly halfway at 15 digits: to the even one, down and up
    assert.deepEqual([100000000000000.5, 100000000000001.5].map((value) => formatG(value, 15)), ['100000000000000', '100000000000002']);
    assert.deepEqual([2.5, 3.5, 0.375, 99.5].map((value) => formatG(value, value < 10 && value > 1 ? 1 : 2)), ['2', '4', '0.38', '1e+02']);
    assert.deepEqual([1234567890123456789, 5e-324, 1e-4].map((value) => formatG(value, 17)), ['1.2345678901234568e+18', '4.9406564584124654e-324', '0.0001']);
    assert.deepEqual([NaN, Infinity, -Infinity].map((value) => formatG(value, 3)), ['NaN', 'Inf', '-Inf']);
});

test('writes numbers as as.character() does', () => {
    const texts = [[1e5, '1e+05'], [123456, '123456'], [1e-4, '1e-04'], [0.1 + 0.2, '0.3'], [-1e22, '-1e+22'], [0, '0'], [1234.5, '1234.5']];
    for (const [number, text] of texts) assert.equal(numberText(number), text);
    assert.equal(numberText(1e5, 999), '100000');
});
