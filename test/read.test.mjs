import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import * as zlib from 'node:zlib';
import {
    classesOf, isNA, naTag, numberAt, RDataError, readRData, readRDataAsync, textAt, vectorLength,
} from '../dist/index.js';
import { describe } from './describe.mjs';

// Written by R: see fixtures/make.R.
const folder = new URL('fixtures/', import.meta.url);
const bytesOf = (name) => new Uint8Array(readFileSync(new URL(name, folder)));
const { gunzipSync, gzipSync } = zlib;
// Node reads it from 22.15.
const hasZstd = typeof zlib.zstdDecompressSync === 'function';
/** A file of 32-bit numbers, as R writes most of what is in one. */
const words = (...numbers) => {
    const bytes = Buffer.alloc(14 + 4 * numbers.length);
    bytes.write('X\n', 'latin1');
    bytes.writeInt32BE(2, 2);
    numbers.forEach((number, at) => bytes.writeInt32BE(number, 14 + 4 * at));
    return bytes;
};

/** The error `call` ends with, which must be an RDataError. */
function refusal(call) {
    try {
        call();
    } catch (error) {
        assert.ok(error instanceof RDataError, String(error?.stack ?? error));
        return error;
    }
    return undefined;
}

for (const line of readFileSync(new URL('expected.jsonl', folder), 'utf8').trim().split('\n')) {
    const { file, objects } = JSON.parse(line);
    test(`reads ${file} as R does, at once and in slices`, { skip: file === 'types_zstd.rds' && !hasZstd }, async () => {
        const read = readRData(bytesOf(file));
        assert.equal(read.format, file.slice(-3));
        assert.deepEqual(read.objects.map(({ name, value }) => ({ name, value: describe(value) })), objects);
        let pauses = 0;
        assert.deepEqual(await readRDataAsync(bytesOf(file), { pause: async () => { pauses++; } }), read);
        if (file.startsWith('long_')) assert.ok(pauses > 5, `${pauses} pauses`);
    });
}

test('keeps, for tables, only what a table can show', async () => {
    const [everything, second] = readRData(bytesOf('everything.rda'), { keep: 'tables' }).objects;
    assert.deepEqual([everything.name, second.name], ['everything', 'second']);
    // Neither is a table: what they are is kept, and none of what they hold.
    assert.deepEqual(second.value, { type: 'character', values: [] });
    const { objects } = readRData(bytesOf('objects.rda'), { keep: 'tables' });
    const all = new Map(readRData(bytesOf('objects.rda')).objects.map(({ name, value }) => [name, value]));
    const kept = new Map(objects.map(({ name, value }) => [name, value]));
    for (const table of ['cars', 'grid', 'plain', 'compact']) assert.deepEqual(kept.get(table), all.get(table), table);
    assert.deepEqual(classesOf(kept.get('model')), ['lm']);
    assert.equal(kept.get('model').values.length, 0);
    assert.ok(kept.get('model').length > 0);
    assert.equal(kept.get('f').kind, 'function');
    assert.deepEqual(await readRDataAsync(bytesOf('objects.rda'), { keep: 'tables' }), { format: 'rda', objects, unknownEncoding: undefined });
});

test('reads the table beside more objects than it keeps, and refuses to keep them all', () => {
    const { objects } = readRData(bytesOf('beside.rda'), { keep: 'tables' });
    assert.deepEqual(objects.map(({ name }) => name), ['beside', 'table']);
    assert.equal(vectorLength(objects[1].value.values[0]), 2);
    // Two million of NULL, in a file of 8 kB.
    const count = 2_000_001;
    const list = Buffer.alloc(14 + 8 + 4 * count);
    list.write('X\n', 'latin1');
    list.writeInt32BE(2, 2);
    list.writeInt32BE(19, 14);
    list.writeInt32BE(count, 18);
    for (let at = 0; at < count; at++) list.writeInt32BE(254, 22 + 4 * at);
    const error = refusal(() => readRData(gzipSync(list)));
    assert.deepEqual([error.code, error.message], ['too-large', 'it holds too many objects']);
});

test('reads objects nested thousands deep', () => {
    let { value } = readRData(bytesOf('inside.rds')).objects[0];
    let depth = 0;
    for (; value.type === 'list'; depth++) [value] = value.values;
    assert.equal(depth, 5000);
    assert.equal(numberAt(value, 0), 1);
});

test('keeps the class of an environment first met inside another', () => {
    const { value } = readRData(bytesOf('held.rds')).objects[0];
    assert.deepEqual(value.values.map((one) => [one.kind, classesOf(one)]), [['environment', []], ['environment', ['R6']]]);
});

test('reads a class whose names R left as numbers', () => {
    const read = (keep) => readRData(bytesOf('class_of_numbers.rds'), { keep }).objects[0].value;
    assert.deepEqual(classesOf(read('all')), ['1', '2']);
    // As any list with a class, it is no list of tables.
    assert.deepEqual(classesOf(read('tables')), ['1', '2']);
    assert.equal(read('tables').values.length, 0);
    // However many it has
    const many = new Map([['class', { type: 'character', values: Array(2_000_000).fill('a') }]]);
    assert.equal(classesOf({ type: 'null', attributes: many }).length, 1000);
    const numbers = { type: 'sequence', of: 'integer', length: 2 ** 40, start: 1, step: 1 };
    const attributes = new Map([['class', { type: 'numberText', numbers, scipen: 0, decimalMark: '.' }]]);
    assert.deepEqual(classesOf({ type: 'null', attributes }), ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10']);
});

test('writes no more of a decimal mark than R does', () => {
    const long = Buffer.from(bytesOf('mark.rds')).toString('latin1').replace('\n2\n$&\n', () => `\n${1e6}\n${'$'.repeat(1e6)}\n`);
    const { value } = readRData(Buffer.from(long, 'latin1')).objects[0];
    assert.deepEqual([0, 1].map((index) => textAt(value, index)), ['1$$$$$$$$$5', '-2$$$$$$$$$25']);
});

test('reads code nested thousands deep', () => {
    const deep = words(21, 0, ...Array.from({ length: 5000 }, () => [254, 1, 21]).flat(), 254, 0);
    assert.equal(readRData(deep).objects[0].value.kind, 'function');
});

test('pauses among many short lists', async () => {
    const lists = words(19, 200, ...Array.from({ length: 200 }, () => [19, 200, ...Array(200).fill(254)]).flat());
    let pauses = 0;
    await readRDataAsync(lists, { pause: () => { pauses++; } });
    assert.ok(pauses >= 4, `${pauses} pauses`);
});

test('tells missing numbers apart', () => {
    const { value } = readRData(bytesOf('types_gzip.rds')).objects[0];
    const names = value.attributes.get('names').values;
    const column = (name) => value.values[names.indexOf(name)];
    assert.deepEqual([0, 1, 2].map((at) => isNA(column('dbl').values, at)), [false, true, false]);
    assert.equal(naTag(column('answer').values, 2), 'a');
    assert.equal(naTag(column('dbl').values, 1), undefined);
    assert.equal(textAt(column('chr'), 1), null);
});

test('reads text in the encoding the file names, and says when it cannot', () => {
    const marked = Buffer.concat([Buffer.from([0, 0, 0x80, 9, 0, 0, 0, 6]), Buffer.from('日本')]);
    const withEncoding = (name) => {
        const bytes = Buffer.from(bytesOf('types_plain.rds'));
        bytes.write(name, bytes.indexOf('UTF-8'), 'latin1');
        // Shift JIS for 日本, then `ab`, not marked as UTF-8.
        Buffer.from([0, 0, 0, 9, 0, 0, 0, 6, 0x93, 0xfa, 0x96, 0x7b, 0x61, 0x62]).copy(bytes, bytes.indexOf(marked));
        return readRData(bytes);
    };
    const known = withEncoding('CP932');
    assert.equal(known.objects[0].value.values[4].values[1], '日本ab');
    assert.equal(known.unknownEncoding, undefined);
    assert.equal(withEncoding('CP999').unknownEncoding, 'CP999');
});

test('says why a file cannot be read', () => {
    const why = (bytes, options) => {
        const { code, message } = refusal(() => readRData(bytes, options));
        return [code, message];
    };
    assert.deepEqual(why(Buffer.from('id,name\n1,a\n')), ['not-r-data', 'it is not a file saveRDS() or save() wrote']);
    assert.deepEqual(why(new Uint8Array()), ['not-r-data', 'it is not a file saveRDS() or save() wrote']);
    assert.equal(why(Buffer.from('B\n\0\0\0\0'))[0], 'unsupported');
    assert.equal(why(Buffer.from('RDX1\n'))[0], 'unsupported');
    if (!hasZstd) assert.deepEqual(why(bytesOf('types_zstd.rds')), ['unsupported', 'it is compressed with zstd, which is not supported here']);
    for (const name of ['long_xz.rds', 'long_bzip2.rds', 'long_gzip', 'types_plain.rds', ...(hasZstd ? ['types_zstd.rds'] : [])]) {
        const bytes = name === 'long_gzip' ? gzipSync(Buffer.alloc(200_000)) : bytesOf(name);
        assert.deepEqual(why(bytes, { maxBytes: 1000 }), ['too-large', 'it holds more than 0 MiB once decompressed'], name);
        assert.equal(refusal(() => readRData(bytes, { maxBytes: Infinity }))?.code, name === 'long_gzip' ? 'not-r-data' : undefined, name);
    }
});

test('waits for a pause, and stops when it throws', async () => {
    const stop = new Error('stop');
    await assert.rejects(readRDataAsync(bytesOf('long_xz.rds'), { pause: () => { throw stop; } }), stop);
    let turns = 0;
    const timer = setInterval(() => { turns++; }, 1);
    await readRDataAsync(bytesOf('long_bzip2.rds'));
    clearInterval(timer);
    assert.ok(turns > 0, 'other events are let in unasked');
});

test('refuses a file cut short at any point', () => {
    for (const name of ['types_gzip.rds', 'types_bzip2.rds', 'types_xz.rds', 'types_zstd.rds', 'types_plain.rds', 'types_ascii.rds', 'everything.rda']) {
        const whole = bytesOf(name);
        for (let length = 0; length < whole.length - 1; length += Math.max(1, Math.floor(whole.length / 60))) {
            assert.ok(refusal(() => readRData(whole.subarray(0, length))), `${name} at ${length}`);
        }
    }
});

test('refuses or reads a file with a damaged byte, without failing any other way', () => {
    for (const name of ['objects.rda', 'everything.rda']) {
        const whole = gunzipSync(bytesOf(name));
        for (let at = 5; at < whole.length; at += 3) {
            for (const keep of ['all', 'tables']) {
                const damaged = Uint8Array.from(whole);
                damaged[at] ^= 0xff;
                refusal(() => readRData(damaged, { keep }));
            }
        }
    }
    for (const name of ['types_bzip2.rds', 'types_xz.rds', 'types_zstd.rds']) {
        const compressed = bytesOf(name);
        for (let at = 0; at < compressed.length; at += 3) {
            const damaged = Uint8Array.from(compressed);
            damaged[at] ^= 0x10;
            refusal(() => readRData(damaged));
        }
    }
});
