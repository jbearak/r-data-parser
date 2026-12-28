// The compressions R's saveRDS() and save() write. Node decompresses gzip and
// zstd; bzip2 (what usethis::use_data writes) and xz are decoded here.
import { Buffer } from 'node:buffer';
import * as zlib from 'node:zlib';
import { RDataError } from './error';
import { type Task, run, runInSlices } from './task';

function tooLarge(limit: number): RDataError {
    return new RDataError(
        'too-large',
        `it holds more than ${Math.floor(limit / (1024 * 1024)).toLocaleString('en-US')} MiB once decompressed`,
    );
}

function damaged(): RDataError {
    return new RDataError('damaged', 'its compressed data is damaged or incomplete');
}

function startsWith(bytes: Uint8Array, ...magic: number[]): boolean {
    return magic.every((byte, index) => bytes[index] === byte);
}

const isGzip = (file: Uint8Array) => startsWith(file, 0x1f, 0x8b);

function isZstd(file: Uint8Array): boolean {
    if (!startsWith(file, 0x28, 0xb5, 0x2f, 0xfd)) return false;
    // Absent from Node before 22.15.
    if (typeof zlib.zstdDecompress === 'function') return true;
    throw new RDataError('unsupported', 'it is compressed with zstd, which is not supported here');
}

/** The bytes R serialized, whatever the file is compressed with. */
export function decompress(file: Uint8Array, limit: number): Buffer {
    try {
        if (isGzip(file)) return zlib.gunzipSync(file, { maxOutputLength: limit });
        if (isZstd(file)) return zlib.zstdDecompressSync(file, { maxOutputLength: limit });
    } catch (error) {
        throw zlibError(error, limit);
    }
    return run(decompressHere(file, limit));
}

/** As `decompress`, but off this thread, or in slices with `pause` between them. */
export async function decompressAsync(file: Uint8Array, limit: number, pause: () => void | Promise<void>): Promise<Buffer> {
    if (isGzip(file)) return byZlib(zlib.gunzip, file, limit);
    if (isZstd(file)) return byZlib(zlib.zstdDecompress, file, limit);
    return runInSlices(decompressHere(file, limit), pause);
}

function* decompressHere(file: Uint8Array, limit: number): Task<Buffer> {
    if (startsWith(file, 0x42, 0x5a, 0x68)) return yield* bunzip2(file, limit);
    if (startsWith(file, 0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00)) return yield* unxz(file, limit);
    if (file.length > limit) throw tooLarge(limit);
    return Buffer.from(file.buffer, file.byteOffset, file.byteLength);
}

type ZlibCall = (
    bytes: Uint8Array,
    options: { maxOutputLength: number },
    callback: (error: Error | null, result: Buffer) => void,
) => void;

function byZlib(call: ZlibCall, file: Uint8Array, limit: number): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        call(file, { maxOutputLength: limit }, (error, result) => {
            if (error) reject(zlibError(error, limit));
            else resolve(result);
        });
    });
}

function zlibError(error: unknown, limit: number): RDataError {
    if (error instanceof RDataError) return error;
    return (error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE' ? tooLarge(limit) : damaged();
}

/** Bytes written so far, in a buffer that grows as they need it. */
class Output {
    bytes: Buffer;
    length = 0;

    constructor(compressed: number, private readonly limit: number) {
        this.bytes = Buffer.allocUnsafe(Math.min(limit, Math.max(4096, compressed * 6)));
    }

    reserve(more: number): void {
        const needed = this.length + more;
        if (needed <= this.bytes.length) return;
        if (needed > this.limit) throw tooLarge(this.limit);
        const grown = Buffer.allocUnsafe(Math.min(this.limit, Math.max(needed, this.bytes.length * 2)));
        this.bytes.copy(grown, 0, 0, this.length);
        this.bytes = grown;
    }

    finish(): Buffer {
        return this.bytes.subarray(0, this.length);
    }
}

// ------------------------------------------------------------------- bzip2

const BZIP2_CRC = Uint32Array.from({ length: 256 }, (_, byte) => {
    let crc = byte << 24;
    for (let bit = 0; bit < 8; bit++) crc = crc < 0 ? (crc << 1) ^ 0x04c11db7 : crc << 1;
    return crc;
});
const MAX_CODE_BITS = 20;
const SYMBOLS_PER_SELECTOR = 50;

/** One Huffman table: codes of each length are consecutive, in symbol order. */
interface HuffmanTable {
    readonly min: number;
    /** The largest code of each length, or -1; then the offset of its codes in `symbols`. */
    readonly limit: Int32Array;
    readonly base: Int32Array;
    readonly symbols: Uint16Array;
}

function huffmanTable(lengths: Uint8Array): HuffmanTable {
    const limit = new Int32Array(MAX_CODE_BITS + 1).fill(-1);
    const base = new Int32Array(MAX_CODE_BITS + 1);
    const symbols = new Uint16Array(lengths.length);
    let min = 0;
    let code = 0;
    let count = 0;
    for (let bits = 1; bits <= MAX_CODE_BITS; bits++) {
        base[bits] = count - code;
        const before = count;
        for (let symbol = 0; symbol < lengths.length; symbol++) {
            if (lengths[symbol] === bits) symbols[count++] = symbol;
        }
        code += count - before;
        if (count > before) {
            if (min === 0) min = bits;
            limit[bits] = code - 1;
        }
        code *= 2;
    }
    return { min, limit, base, symbols };
}

function* bunzip2(file: Uint8Array, maxBytes: number): Task<Buffer> {
    const out = new Output(file.length, maxBytes);
    let at = 0;
    let held = 0;
    let heldBits = 0;
    /** Up to 24 bits. */
    const bits = (count: number): number => {
        while (heldBits < count) {
            if (at >= file.length) throw damaged();
            held = ((held << 8) | file[at++]) >>> 0;
            heldBits += 8;
        }
        heldBits -= count;
        const value = held >>> heldBits;
        held &= (1 << heldBits) - 1;
        return value;
    };

    while (at < file.length) {
        if (bits(24) !== 0x425a68) throw damaged();
        const level = bits(8) - 0x30;
        if (level < 1 || level > 9) throw damaged();
        const block = new Uint32Array(level * 100_000);
        for (;;) {
            const high = bits(24);
            const low = bits(24);
            const crc = ((bits(16) << 16) | bits(16)) >>> 0;
            if (high === 0x177245 && low === 0x385090) break;
            if (high !== 0x314159 || low !== 0x265359) throw damaged();
            if (readBlock(block, bits, out) !== crc) throw damaged();
            yield;
        }
        // Another stream starts on a whole byte.
        held = 0;
        heldBits = 0;
    }
    return out.finish();
}

/** Decode one block onto `out`; returns its checksum. */
function readBlock(block: Uint32Array, bits: (count: number) => number, out: Output): number {
    if (bits(1) !== 0) throw new RDataError('unsupported', 'it was compressed by a bzip2 too old to read');
    const origin = bits(24);

    const usedGroups = bits(16);
    const recent = new Uint8Array(256);
    let recentCount = 0;
    for (let group = 0; group < 16; group++) {
        if ((usedGroups & (0x8000 >> group)) === 0) continue;
        const used = bits(16);
        for (let byte = 0; byte < 16; byte++) {
            if ((used & (0x8000 >> byte)) !== 0) recent[recentCount++] = group * 16 + byte;
        }
    }
    if (recentCount === 0) throw damaged();
    const symbolCount = recentCount + 2;

    const tableCount = bits(3);
    const selectorCount = bits(15);
    if (tableCount < 2 || tableCount > 6 || selectorCount === 0) throw damaged();
    const tableOrder = [0, 1, 2, 3, 4, 5].slice(0, tableCount);
    const selectors = new Uint8Array(selectorCount);
    for (let index = 0; index < selectorCount; index++) {
        let position = 0;
        while (bits(1) === 1) if (++position >= tableCount) throw damaged();
        const [table] = tableOrder.splice(position, 1);
        tableOrder.unshift(table);
        selectors[index] = table;
    }
    const tables: HuffmanTable[] = [];
    for (let table = 0; table < tableCount; table++) {
        const lengths = new Uint8Array(symbolCount);
        let length = bits(5);
        for (let symbol = 0; symbol < symbolCount; symbol++) {
            for (;;) {
                if (length < 1 || length > MAX_CODE_BITS) throw damaged();
                if (bits(1) === 0) break;
                length += bits(1) === 0 ? 1 : -1;
            }
            lengths[symbol] = length;
        }
        tables.push(huffmanTable(lengths));
    }

    // Move-to-front positions and runs of the front byte, into `block`.
    const counts = new Uint32Array(257);
    const end = symbolCount - 1;
    let length = 0;
    let run = 0;
    let runUnit = 1;
    decode: for (let selector = 0; ; selector++) {
        if (selector >= selectorCount) throw damaged();
        const { min, limit, base, symbols } = tables[selectors[selector]];
        for (let index = 0; index < SYMBOLS_PER_SELECTOR; index++) {
            let size = min;
            let code = bits(size);
            while (code > limit[size]) {
                if (++size > MAX_CODE_BITS) throw damaged();
                code = (code << 1) | bits(1);
            }
            const symbol = symbols[code + base[size]];
            if (symbol <= 1) {
                run += runUnit << symbol;
                runUnit *= 2;
                if (run > block.length) throw damaged();
                continue;
            }
            if (run > 0) {
                if (length + run > block.length) throw damaged();
                block.fill(recent[0], length, length + run);
                counts[recent[0] + 1] += run;
                length += run;
                run = 0;
                runUnit = 1;
            }
            if (symbol === end) break decode;
            if (length >= block.length) throw damaged();
            const position = symbol - 1;
            const byte = recent[position];
            // Mostly a few places, for which a call to move them costs more.
            for (let place = position; place > 0; place--) recent[place] = recent[place - 1];
            recent[0] = byte;
            block[length++] = byte;
            counts[byte + 1]++;
        }
    }
    if (origin >= length) throw damaged();

    // Undo the Burrows-Wheeler transform: each entry's upper bits link to the next.
    for (let byte = 0; byte < 256; byte++) counts[byte + 1] += counts[byte];
    for (let index = 0; index < length; index++) block[counts[block[index] & 0xff]++] |= index << 8;

    // Four equal bytes are followed by a count of more of them.
    let crc = 0xffffffff | 0;
    let link = block[origin] >>> 8;
    let previous = -1;
    let repeats = 0;
    let at = out.length;
    let bytes = out.bytes;
    let room = bytes.length;
    for (let index = 0; index < length; index++) {
        const entry = block[link];
        link = entry >>> 8;
        const byte = entry & 0xff;
        let copies = 1;
        let value = byte;
        if (repeats === 4) {
            copies = byte;
            value = previous;
            repeats = 0;
            previous = -1;
        } else if (byte === previous) {
            repeats++;
        } else {
            previous = byte;
            repeats = 1;
        }
        if (at + copies > room) {
            out.length = at;
            out.reserve(copies);
            bytes = out.bytes;
            room = bytes.length;
        }
        for (let copy = 0; copy < copies; copy++) {
            bytes[at++] = value;
            crc = (crc << 8) ^ BZIP2_CRC[((crc >>> 24) ^ value) & 0xff];
        }
    }
    out.length = at;
    return ~crc >>> 0;
}

// ---------------------------------------------------------------------- xz

const LZMA2_FILTER = 0x21;
/** Bytes of check after a block, by the stream's check type. */
const XZ_CHECK_BYTES = [0, 4, 4, 4, 8, 8, 8, 16, 16, 16, 32, 32, 32, 64, 64, 64];
const XZ_CRC32 = 1;

function* unxz(file: Uint8Array, maxBytes: number): Task<Buffer> {
    const input = Buffer.from(file.buffer, file.byteOffset, file.byteLength);
    const out = new Output(file.length, maxBytes);
    const need = (at: number, count: number) => {
        if (at + count > input.length) throw damaged();
    };
    /** A little-endian base-128 number, and where it ends. */
    const variable = (at: number): [value: number, end: number] => {
        let value = 0;
        for (let index = 0; index < 8; index++) {
            need(at, 1);
            const byte = input[at++];
            value += (byte & 0x7f) * 2 ** (7 * index);
            if (byte < 0x80) return [value, at];
        }
        throw damaged();
    };

    let at = 0;
    while (at < input.length) {
        // Streams may be padded with zeros, four at a time.
        if (input[at] === 0) {
            at++;
            continue;
        }
        need(at, 12);
        if (input.readUIntBE(at, 6) !== 0xfd377a585a00) throw damaged();
        const check = input[at + 7] & 0x0f;
        at += 12;
        for (;;) {
            need(at, 1);
            if (input[at] === 0) break;
            const headerEnd = at + (input[at] + 1) * 4;
            need(at, headerEnd - at);
            if (zlib.crc32(input.subarray(at, headerEnd - 4)) !== input.readUInt32LE(headerEnd - 4)) throw damaged();
            const flags = input[at + 1];
            let field = at + 2;
            if ((flags & 0x40) !== 0) [, field] = variable(field);
            if ((flags & 0x80) !== 0) [, field] = variable(field);
            if ((flags & 0x03) !== 0 || input[field] !== LZMA2_FILTER) {
                throw new RDataError('unsupported', 'it is compressed with an xz filter that is not supported');
            }
            const blockStart = headerEnd;
            const blockOut = out.length;
            const lzma = new LzmaDecoder(input, out);
            at = headerEnd;
            while ((at = lzma.readChunk(at)) > 0) yield;
            at = lzma.end;
            at += (4 - ((at - blockStart) & 3)) & 3;
            need(at, XZ_CHECK_BYTES[check]);
            if (check === XZ_CRC32
                && zlib.crc32(out.bytes.subarray(blockOut, out.length)) !== input.readUInt32LE(at)) throw damaged();
            at += XZ_CHECK_BYTES[check];
        }
        // The index of the blocks above, which were read in order, then the footer.
        const indexStart = at;
        let count: number;
        [count, at] = variable(at + 1);
        for (let field = 0; field < count * 2; field++) [, at] = variable(at);
        at += (4 - ((at - indexStart) & 3)) & 3;
        need(at, 16);
        at += 16;
    }
    return out.finish();
}

const PROBABILITY_START = 1024;
const TOP = 0x1000000;
const MATCH_MIN = 2;
const STATES = 12;
const POSITION_STATES = 16;

/** Probabilities for a match length: a choice of short, middle or long. */
interface LengthModel {
    readonly choice: Uint16Array;
    readonly low: Uint16Array;
    readonly middle: Uint16Array;
    readonly high: Uint16Array;
}

function probabilities(count: number): Uint16Array {
    return new Uint16Array(count).fill(PROBABILITY_START);
}

function lengthModel(): LengthModel {
    return {
        choice: probabilities(2),
        low: probabilities(POSITION_STATES * 8),
        middle: probabilities(POSITION_STATES * 8),
        high: probabilities(256),
    };
}

function lzmaModels(literalBits: number) {
    return {
        literal: probabilities(0x300 << literalBits),
        isMatch: probabilities(STATES * POSITION_STATES),
        isRepeat: probabilities(STATES),
        isRepeatOther: probabilities(STATES),
        isRepeat1: probabilities(STATES),
        isRepeat2: probabilities(STATES),
        isLongRepeat: probabilities(STATES * POSITION_STATES),
        slot: probabilities(4 * 64),
        special: probabilities(128),
        align: probabilities(16),
        matchLength: lengthModel(),
        repeatLength: lengthModel(),
    };
}

/** Decodes one LZMA2 block's chunks; `out` holds the dictionary they copy from. */
class LzmaDecoder {
    /** Where the block's data ends, once `readChunk` has returned 0. */
    end = 0;
    private dictionaryStart = -1;
    private models: ReturnType<typeof lzmaModels> | undefined;
    private literalContext = 0;
    private literalPosition = 0;
    private positionBits = 0;
    private state = 0;
    private readonly repeats = [0, 0, 0, 0];

    constructor(private readonly input: Buffer, private readonly out: Output) {}

    /** Decode the chunk at `at`; returns where the next one starts, or 0 after the last. */
    readChunk(at: number): number {
        const { input, out } = this;
        if (at >= input.length) throw damaged();
        const control = input[at];
        if (control === 0) {
            this.end = at + 1;
            return 0;
        }
        if (control === 1 || control >= 0xe0) this.dictionaryStart = out.length;
        else if (this.dictionaryStart < 0) throw damaged();
        if (control < 0x80) {
            if (control > 2 || at + 3 > input.length) throw damaged();
            const size = input.readUInt16BE(at + 1) + 1;
            if (at + 3 + size > input.length) throw damaged();
            out.reserve(size);
            input.copy(out.bytes, out.length, at + 3, at + 3 + size);
            out.length += size;
            return at + 3 + size;
        }
        const hasProperties = control >= 0xc0;
        const start = at + (hasProperties ? 6 : 5);
        if (start > input.length) throw damaged();
        const size = ((control & 0x1f) << 16) + input.readUInt16BE(at + 1) + 1;
        const packed = input.readUInt16BE(at + 3) + 1;
        if (start + packed > input.length) throw damaged();
        if (hasProperties) {
            const properties = input[at + 5];
            if (properties >= 9 * 5 * 5) throw damaged();
            this.literalContext = properties % 9;
            this.literalPosition = Math.floor(properties / 9) % 5;
            this.positionBits = Math.floor(properties / 45);
            if (this.literalContext + this.literalPosition > 4) throw damaged();
        }
        if (control >= 0xa0) {
            if (!hasProperties && this.models === undefined) throw damaged();
            this.models = lzmaModels(this.literalContext + this.literalPosition);
            this.state = 0;
            this.repeats.fill(0);
        }
        if (this.models === undefined) throw damaged();
        out.reserve(size);
        this.decode(this.models, start, start + packed, out.length + size);
        return start + packed;
    }

    private decode(models: ReturnType<typeof lzmaModels>, start: number, inputEnd: number, outEnd: number): void {
        const { input, dictionaryStart, literalContext } = this;
        const bytes = this.out.bytes;
        const positionMask = (1 << this.positionBits) - 1;
        const literalMask = (1 << this.literalPosition) - 1;
        let at = start + 5;
        if (at > inputEnd) throw damaged();
        let range = 0xffffffff;
        let code = input.readUInt32BE(start + 1);
        let position = this.out.length;
        let state = this.state;
        let [rep0, rep1, rep2, rep3] = this.repeats;

        const normalize = () => {
            if (range >= TOP) return;
            if (at >= inputEnd) throw damaged();
            range = (range << 8) >>> 0;
            code = ((code << 8) | input[at++]) >>> 0;
        };
        const bit = (model: Uint16Array, index: number): number => {
            normalize();
            const probability = model[index];
            const bound = (range >>> 11) * probability;
            if (code < bound) {
                range = bound;
                model[index] = probability + ((2048 - probability) >> 5);
                return 0;
            }
            range -= bound;
            code -= bound;
            model[index] = probability - (probability >> 5);
            return 1;
        };
        const tree = (model: Uint16Array, base: number, count: number): number => {
            let symbol = 1;
            for (let index = 0; index < count; index++) symbol = (symbol << 1) | bit(model, base + symbol);
            return symbol - (1 << count);
        };
        const reverseTree = (model: Uint16Array, base: number, count: number): number => {
            let node = 1;
            let value = 0;
            for (let index = 0; index < count; index++) {
                const next = bit(model, base + node);
                node = (node << 1) | next;
                value |= next << index;
            }
            return value;
        };
        const direct = (count: number): number => {
            let value = 0;
            for (let index = 0; index < count; index++) {
                normalize();
                range >>>= 1;
                const next = code >= range ? 1 : 0;
                if (next === 1) code -= range;
                value = value * 2 + next;
            }
            return value;
        };
        const matchLength = (model: LengthModel, positionState: number): number => {
            if (bit(model.choice, 0) === 0) return MATCH_MIN + tree(model.low, positionState * 8, 3);
            if (bit(model.choice, 1) === 0) return MATCH_MIN + 8 + tree(model.middle, positionState * 8, 3);
            return MATCH_MIN + 16 + tree(model.high, 0, 8);
        };

        while (position < outEnd) {
            // Positions count from the dictionary's start.
            const offset = position - dictionaryStart;
            const positionState = offset & positionMask;
            if (bit(models.isMatch, state * POSITION_STATES + positionState) === 0) {
                const previous = offset > 0 ? bytes[position - 1] : 0;
                const base = 0x300 * (((offset & literalMask) << literalContext)
                    + (previous >> (8 - literalContext)));
                let symbol = 1;
                if (state >= 7) {
                    if (rep0 >= offset) throw damaged();
                    let matched = bytes[position - rep0 - 1];
                    while (symbol < 0x100) {
                        const matchBit = matched >> 7;
                        matched = (matched << 1) & 0xff;
                        const next = bit(models.literal, base + ((1 + matchBit) << 8) + symbol);
                        symbol = (symbol << 1) | next;
                        if (matchBit !== next) break;
                    }
                }
                while (symbol < 0x100) symbol = (symbol << 1) | bit(models.literal, base + symbol);
                bytes[position++] = symbol & 0xff;
                state = state < 4 ? 0 : state < 10 ? state - 3 : state - 6;
                continue;
            }
            let length: number;
            if (bit(models.isRepeat, state) === 0) {
                rep3 = rep2;
                rep2 = rep1;
                rep1 = rep0;
                length = matchLength(models.matchLength, positionState);
                state = state < 7 ? 7 : 10;
                const slot = tree(models.slot, Math.min(length - MATCH_MIN, 3) * 64, 6);
                if (slot < 4) {
                    rep0 = slot;
                } else {
                    const extra = (slot >> 1) - 1;
                    const base = (2 | (slot & 1)) * 2 ** extra;
                    rep0 = slot < 14
                        ? base + reverseTree(models.special, base - slot, extra)
                        : base + direct(extra - 4) * 16 + reverseTree(models.align, 0, 4);
                }
            } else {
                if (bit(models.isRepeatOther, state) === 0) {
                    if (bit(models.isLongRepeat, state * POSITION_STATES + positionState) === 0) {
                        if (rep0 >= offset) throw damaged();
                        state = state < 7 ? 9 : 11;
                        bytes[position] = bytes[position - rep0 - 1];
                        position++;
                        continue;
                    }
                } else if (bit(models.isRepeat1, state) === 0) {
                    [rep0, rep1] = [rep1, rep0];
                } else if (bit(models.isRepeat2, state) === 0) {
                    [rep0, rep1, rep2] = [rep2, rep0, rep1];
                } else {
                    [rep0, rep1, rep2, rep3] = [rep3, rep0, rep1, rep2];
                }
                length = matchLength(models.repeatLength, positionState);
                state = state < 7 ? 8 : 11;
            }
            if (rep0 >= offset || position + length > outEnd) throw damaged();
            const from = position - rep0 - 1;
            for (let index = 0; index < length; index++) bytes[position + index] = bytes[from + index];
            position += length;
        }
        normalize();
        if (at !== inputEnd || code !== 0) throw damaged();
        this.out.length = position;
        this.state = state;
        this.repeats[0] = rep0;
        this.repeats[1] = rep1;
        this.repeats[2] = rep2;
        this.repeats[3] = rep3;
    }
}
