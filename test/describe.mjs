// What this package reads, in the words of scripts/describe.R.
import { createHash } from 'node:crypto';
import { isVector, numberAt, textAt, vectorLength } from '../dist/index.js';

const INLINE = 200;
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** The values' bytes, high ones first. */
function bigEndian(values, size) {
    const bytes = Buffer.from(Uint8Array.from(Buffer.from(values.buffer, values.byteOffset, values.byteLength)));
    if (size === 4) bytes.swap32();
    if (size === 8) bytes.swap64();
    return bytes;
}

function numbers(values, size, width = size) {
    const bytes = bigEndian(values, size);
    if (bytes.length / width > INLINE) return hash(bytes);
    return Array.from({ length: bytes.length / width }, (_, at) => bytes.toString('hex', at * width, (at + 1) * width));
}

function vector(value) {
    const length = vectorLength(value);
    switch (value.type) {
        case 'character':
        case 'numberText': {
            const texts = Array.from({ length }, (_, at) => textAt(value, at));
            return { type: 'character', length, values: length > INLINE ? hash(texts.map((text) => text ?? '\u0001').join('\n')) : texts };
        }
        case 'sequence': {
            const all = Array.from({ length }, (_, at) => numberAt(value, at));
            return value.of === 'integer'
                ? { type: 'integer', length, values: numbers(Int32Array.from(all), 4) }
                : { type: 'double', length, values: numbers(Float64Array.from(all), 8) };
        }
        case 'complex':
            return { type: 'complex', length, values: numbers(value.values, 8, 16) };
        case 'raw':
            return { type: 'raw', length, values: numbers(value.values, 1) };
        default:
            return { type: value.type, length, values: numbers(value.values, value.type === 'double' ? 8 : 4) };
    }
}

export function describe(value) {
    if (value.type === 'other' && ['environment', 'pointer', 'unknown'].includes(value.kind)) return { type: value.kind };
    if (value.type === 'null') return { type: 'null' };
    if (value.type === 'symbol') return { type: 'symbol', name: value.name };
    const said = value.type === 'other' ? { type: value.kind }
        : value.type === 'pairlist' ? { type: 'pairlist', tags: value.tags.map((tag) => tag ?? ''), values: value.values.map(describe) }
        : isVector(value) ? vector(value)
            : { type: 'list', values: value.values.map(describe) };
    if (value.attributes?.size > 0) {
        said.attributes = Object.fromEntries([...value.attributes].map(([name, attribute]) => [name, describe(attribute)]));
    }
    return said;
}
