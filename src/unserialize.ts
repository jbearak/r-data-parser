// Reads what R's serialize() writes: the contents of .rds files, and of .rda
// files after their first line. The layout follows R's src/main/serialize.c.
import { Buffer, isAscii, isUtf8 } from 'node:buffer';
import { RDataError } from './error';
import type { Task } from './task';
import { NA_INTEGER, type RAttributes, type ROtherKind, type RValue } from './values';

/** Items inside items: far past anything R itself can make sense of. */
const MAX_DEPTH = 100_000;
/** Items this far inside one another go on from an empty stack. */
const DEPTH_PER_STACK = 200;
const VALUES_PER_CHECKPOINT = 1 << 20;
/** For values that each take work of their own: strings, objects, and numbers written as text. */
const ITEMS_PER_CHECKPOINT = 1 << 13;
/**
 * What is kept at most. Each object costs hundreds of bytes, however few the
 * file holds for it. Past these a file is refused, or, when only its tables
 * are kept, the rest is read past. Strings of attributes are counted apart from
 * those of cells then, and a list has far fewer columns or tables than its limit.
 */
const MAX_OBJECTS = 2_000_000;
const MAX_STRINGS = 50_000_000;
const MAX_TABLE_LIST_ITEMS = 100_000;
/** A class or the names of columns, which are kept whatever the rest of the file holds. */
const FEW_STRINGS = 10_000;
/** Distinct strings kept to be shared by the cells that repeat them. */
const MAX_SHARED_STRINGS = 100_000;

const LEVELS_SHIFT = 12;
const HAS_ATTRIBUTES = 1 << 9;
const HAS_TAG = 1 << 10;
const LATIN1 = 1 << 2;
const UTF8 = 1 << 3;
const S4_OBJECT = 1 << 4;
const ASCII = 1 << 6;

/**
 * What a value is read as, which decides what of it is kept. `all` is
 * everything, and the rest are for tables alone: an object of the file, an
 * item of a list that is one, a column (of a data frame), an attribute, or a
 * part of an attribute that is a list. `named` and `links` are the linked
 * lists of an .rda file's objects and of attributes; `info` names a class of
 * ALTREP and `wrapped` is a list whose attributes are on its wrapper. `skip` is
 * nothing that is kept.
 */
type Role = 'all' | 'named' | 'object' | 'item' | 'column' | 'links' | 'attribute' | 'part' | 'info' | 'wrapped' | 'skip';
const ROLE_INSIDE: Readonly<Record<Role, Role>> = {
    all: 'all',
    named: 'object', object: 'item', item: 'column', column: 'skip',
    links: 'attribute', attribute: 'part', part: 'skip', skip: 'skip',
    info: 'attribute', wrapped: 'item',
};
/** The attributes a table's cells, names or header details come from. */
const KEPT_ATTRIBUTES: ReadonlySet<string | undefined> = new Set([
    'class', 'dim', 'dimnames', 'label', 'labels', 'levels', 'names', 'OutDec', 'row.names', 'tzone', 'units',
]);

/** Encodings `TextDecoder` knows by another name than R's. */
const ENCODING_NAMES: ReadonlyMap<string, string> = new Map([
    ['ISO-8859-1', 'windows-1252'],
    ['CP932', 'shift_jis'],
    ['CP936', 'gbk'],
    ['CP949', 'euc-kr'],
    ['CP950', 'big5'],
]);

const NULL: RValue = { type: 'null' };
const other = (kind: ROtherKind, description: string): RValue => ({ type: 'other', kind, description });
const FUNCTION = other('function', 'a function');
const ENVIRONMENT = other('environment', 'an environment');
const LANGUAGE = other('language', 'an expression');
const POINTER = other('pointer', 'an object');
const S4 = other('s4', 'an object');
const DROPPED = other('dropped', 'more text than is kept');

function endsEarly(): RDataError {
    return new RDataError('damaged', 'it is damaged or incomplete');
}

function tooDeep(): RDataError {
    return new RDataError('too-large', 'its objects are nested too deeply');
}

function tooMany(what: string): RDataError {
    return new RDataError('too-large', `it holds too many ${what}`);
}

class Unserializer {
    private at: number;
    private readonly ascii: boolean;
    private encoding: TextDecoder | undefined;
    private readonly latin1 = new TextDecoder('windows-1252');
    private readonly references: RValue[] = [];
    private readonly shared = new Map<string, string>();
    private keptObjects = 0;
    private keptStrings = 0;
    private keptAttributeStrings = 0;
    /** Items read, whether kept or not. */
    private items = 0;
    /** The last long vector of strings kept for an attribute, by length: split() repeats a factor's levels in every part. */
    private readonly longAttributes = new Map<number, readonly (string | null)[]>();
    /** The file's encoding, when it is unknown and some of its text needed it. */
    unknownEncoding: string | undefined;
    private unknownName: string | undefined;

    /** `tablesOnly` as `unserialize` has it. */
    constructor(private readonly bytes: Buffer, start: number, private readonly tablesOnly: boolean) {
        const format = bytes.toString('latin1', start, start + 2);
        if (format !== 'X\n' && format !== 'A\n') {
            throw format === 'B\n'
                ? new RDataError('unsupported', 'it was written by serialize(xdr = FALSE), which is not supported')
                : new RDataError('not-r-data', 'it is not a file saveRDS() or save() wrote');
        }
        this.ascii = format === 'A\n';
        this.at = start + 2;
    }

    *read(root: Role): Task<RValue> {
        const version = this.integer();
        this.integer();
        this.integer();
        if (version !== 2 && version !== 3) {
            throw new RDataError('unsupported', `it is written in version ${version} of R's format, which is not supported`);
        }
        if (version === 3) {
            const name = this.characters(this.integer()).toString('latin1');
            if (name !== 'UTF-8') {
                try {
                    this.encoding = new TextDecoder(ENCODING_NAMES.get(name) ?? name.replace(/^ISO8859-/u, 'ISO-8859-'));
                } catch {
                    // Decided string by string, as for version 2, which names no encoding.
                    this.unknownName = name;
                }
            }
        }
        return yield* this.item(0, root);
    }

    // ------------------------------------------------------------- numbers

    private need(count: number): void {
        if (!(count >= 0) || this.at + count > this.bytes.length) throw endsEarly();
    }

    private word(): string {
        const { bytes } = this;
        while (bytes[this.at] <= 0x20) this.at++;
        const start = this.at;
        while (bytes[this.at] > 0x20) this.at++;
        if (this.at === start) throw endsEarly();
        return bytes.toString('latin1', start, this.at);
    }

    private integer(): number {
        if (this.ascii) {
            const word = this.word();
            const value = word === 'NA' ? NA_INTEGER : Number(word);
            if (!Number.isInteger(value)) throw endsEarly();
            return value;
        }
        this.need(4);
        const value = this.bytes.readInt32BE(this.at);
        this.at += 4;
        return value;
    }

    private doubleWord(into: Float64Array, index: number): void {
        const word = this.word();
        if (word === 'NA') {
            new DataView(into.buffer, into.byteOffset).setBigUint64(index * 8, NA_DOUBLE_BITS, true);
            return;
        }
        // saveRDS(ascii = NA) writes 1.5 as 0x1.8p+0.
        const hex = /^(-?)0x([0-9a-f]+)(?:\.([0-9a-f]+))?p([+-]\d+)$/iu.exec(word);
        let value: number;
        if (hex !== null) {
            const fraction = hex[3] ?? '';
            value = parseInt(hex[2] + fraction, 16) * 2 ** (-4 * fraction.length) * 2 ** Number(hex[4]);
            if (hex[1] === '-') value = -value;
        } else {
            value = word === 'NaN' ? Number.NaN
                : word === 'Inf' ? Number.POSITIVE_INFINITY
                    : word === '-Inf' ? Number.NEGATIVE_INFINITY : Number(word);
            if (Number.isNaN(value) && word !== 'NaN') throw endsEarly();
        }
        into[index] = value;
    }

    /** A vector's length, checked against the bytes its values take at least. */
    private vectorLength(bytesEach: number): number {
        let length = this.integer();
        if (length === -1) {
            const high = this.integer() >>> 0;
            length = high * 2 ** 32 + (this.integer() >>> 0);
        }
        this.need(length * (this.ascii ? 1 : bytesEach));
        return length;
    }

    private get perCheckpoint(): number {
        return this.ascii ? ITEMS_PER_CHECKPOINT : VALUES_PER_CHECKPOINT;
    }

    private *integers(): Task<Int32Array> {
        const values = new Int32Array(this.vectorLength(4));
        for (let start = 0; start < values.length; start += this.perCheckpoint) {
            const part = values.subarray(start, start + this.perCheckpoint);
            if (this.ascii) for (let index = 0; index < part.length; index++) part[index] = this.integer();
            else this.copyValues(part).swap32();
            yield;
        }
        return values;
    }

    private *doubles(perValue: 1 | 2): Task<Float64Array> {
        const values = new Float64Array(this.vectorLength(8 * perValue) * perValue);
        for (let start = 0; start < values.length; start += this.perCheckpoint) {
            const part = values.subarray(start, start + this.perCheckpoint);
            if (this.ascii) for (let index = 0; index < part.length; index++) this.doubleWord(part, index);
            else this.copyValues(part).swap64();
            yield;
        }
        return values;
    }

    /** The next bytes, copied over `values` as they are: big-endian, and so to be swapped. */
    private copyValues(values: Int32Array | Float64Array): Buffer {
        const into = Buffer.from(values.buffer as ArrayBuffer, values.byteOffset, values.byteLength);
        this.need(into.length);
        this.bytes.copy(into, 0, this.at, this.at + into.length);
        this.at += into.length;
        return into;
    }

    private *rawBytes(): Task<Uint8Array> {
        const length = this.vectorLength(1);
        if (!this.ascii) return Uint8Array.from(this.characters(length));
        const values = new Uint8Array(length);
        for (let index = 0; index < length; index++) {
            values[index] = parseInt(this.word(), 16);
            if ((index + 1) % ITEMS_PER_CHECKPOINT === 0) yield;
        }
        return values;
    }

    /** Go past a vector of `count` numbers of `bytesEach`, or of one word each in an ASCII file. */
    private *skipNumbers(bytesEach: number, wordsEach = 1): Task<void> {
        const length = this.vectorLength(bytesEach);
        if (!this.ascii) {
            this.at += length * bytesEach;
            return;
        }
        for (let index = 0; index < length * wordsEach; index++) {
            this.word();
            if ((index + 1) % ITEMS_PER_CHECKPOINT === 0) yield;
        }
    }

    // ------------------------------------------------------------- strings

    /** `length` bytes of text, with the escapes of an ASCII file undone. */
    private characters(length: number): Buffer {
        if (!this.ascii) {
            this.need(length);
            const text = this.bytes.subarray(this.at, this.at + length);
            this.at += length;
            return text;
        }
        this.need(length);
        const { bytes } = this;
        const text = Buffer.alloc(length);
        if (length > 0) while (bytes[this.at] <= 0x20) this.at++;
        for (let index = 0; index < length; index++) {
            this.need(1);
            const byte = bytes[this.at++];
            if (byte !== 0x5c) {
                text[index] = byte;
                continue;
            }
            const octal = /^[0-7]{1,3}/u.exec(bytes.toString('latin1', this.at, this.at + 3));
            if (octal !== null) {
                text[index] = parseInt(octal[0], 8);
                this.at += octal[0].length;
                continue;
            }
            this.need(1);
            const escaped = bytes[this.at++];
            text[index] = ESCAPES.get(escaped) ?? escaped;
        }
        return text;
    }

    /** A string whose flags were read; null for `NA`. */
    private string(flags: number): string | null {
        const length = this.integer();
        if (length === -1) return null;
        const bytes = this.characters(length);
        const levels = flags >> LEVELS_SHIFT;
        let text: string;
        if ((levels & ASCII) !== 0) text = bytes.toString('latin1');
        else if ((levels & UTF8) !== 0) text = bytes.toString('utf8');
        else if ((levels & LATIN1) !== 0) text = this.latin1.decode(bytes);
        else if (isAscii(bytes)) text = bytes.toString('latin1');
        else if (this.encoding !== undefined) text = this.encoding.decode(bytes);
        else {
            text = isUtf8(bytes) ? bytes.toString('utf8') : this.latin1.decode(bytes);
            this.unknownEncoding = this.unknownName;
        }
        const known = this.shared.get(text);
        if (known !== undefined) return known;
        if (this.shared.size < MAX_SHARED_STRINGS) this.shared.set(text, text);
        return text;
    }

    /** Undefined for strings that are not kept, as when there are too many. */
    private *strings(role: Role): Task<readonly (string | null)[] | undefined> {
        const length = this.vectorLength(8);
        const inAttribute = role === 'attribute' || role === 'part';
        const kept = inAttribute ? this.keptAttributeStrings : this.keptStrings;
        // The same strings as last time take no more room, so they are read to find out.
        let same = inAttribute && length > FEW_STRINGS ? this.longAttributes.get(length) : undefined;
        const fits = kept + length <= MAX_STRINGS;
        if (role === 'all' && !fits) throw tooMany('strings');
        let keep = role !== 'skip' && (same !== undefined || length <= FEW_STRINGS || fits);
        let values: (string | null)[] = [];
        for (let index = 0; index < length; index++) {
            const flags = this.integer();
            if ((flags & 0xff) !== 9) throw endsEarly();
            if (keep) {
                const text = this.string(flags);
                if (same !== undefined && same[index] !== text) {
                    keep = fits;
                    if (keep) values = same.slice(0, index);
                    same = undefined;
                }
                if (keep && same === undefined) values.push(text);
            } else {
                const bytes = this.integer();
                if (bytes !== -1) this.characters(bytes);
            }
            if ((index + 1) % ITEMS_PER_CHECKPOINT === 0) yield;
        }
        if (!keep || same !== undefined) return same;
        if (inAttribute) {
            this.keptAttributeStrings += length;
            if (length > FEW_STRINGS) this.longAttributes.set(length, values);
        } else {
            this.keptStrings += length;
        }
        return values;
    }

    /** Give back the room of attributes kept since `before`, which nothing now holds. */
    private forgetAttributes(before: number): void {
        if (this.keptAttributeStrings === before) return;
        this.keptAttributeStrings = before;
        this.longAttributes.clear();
    }

    // --------------------------------------------------------------- items

    private refer(value: RValue): RValue {
        this.references.push(value);
        return value;
    }

    /** The attributes of a value kept as `role`. */
    private *attributes(depth: number, role: Role): Task<RAttributes | undefined> {
        const list = yield* this.item(depth, role === 'skip' || role === 'all' ? role : 'links');
        if (list.type === 'null' || role === 'skip') return undefined;
        if (list.type !== 'pairlist') throw endsEarly();
        const attributes = new Map<string, RValue>();
        list.values.forEach((value, index) => {
            const tag = list.tags[index];
            if (tag !== undefined) attributes.set(tag, value);
        });
        return attributes;
    }

    private *item(depth: number, role: Role, onNewStack = false): Task<RValue> {
        if (depth % DEPTH_PER_STACK === 0 && !onNewStack) {
            if (depth > MAX_DEPTH) throw tooDeep();
            return (yield this.item(depth, role, true)) as RValue;
        }
        if (++this.items % ITEMS_PER_CHECKPOINT === 0) yield;
        const skip = role === 'skip';
        const flags = this.integer();
        const type = flags & 0xff;
        const inner = depth + 1;
        // A list of nothing but NULL takes room too.
        if (role === 'all' && ++this.keptObjects > MAX_OBJECTS) throw tooMany('objects');
        switch (type) {
            case 254: // NULL
            case 251: // missing argument
            case 252: // unbound value
                return NULL;
            case 253: // global environment
            case 250: // base namespace
            case 242: // empty environment
            case 241: // base environment
                return ENVIRONMENT;
            case 255: {
                const value = this.references[(flags >> 8 || this.integer()) - 1];
                if (value === undefined) throw endsEarly();
                return value;
            }
            case 1: {
                const nameFlags = this.integer();
                if ((nameFlags & 0xff) !== 9) throw endsEarly();
                return this.refer({ type: 'symbol', name: this.string(nameFlags) ?? 'NA' });
            }
            case 247: // persistent name
            case 248: // package
            case 249: // namespace
                this.integer();
                yield* this.strings('skip');
                return this.refer(ENVIRONMENT);
            case 4: {
                this.integer();
                const reference = this.references.length;
                this.refer(ENVIRONMENT);
                for (let part = 0; part < 3; part++) yield* this.item(inner, 'skip');
                // Though it is skipped here, as inside another environment: what is kept may refer to it.
                const attributes = yield* this.attributes(inner, this.tablesOnly ? 'skip' : 'all');
                if (attributes === undefined) return ENVIRONMENT;
                return this.references[reference] = { ...ENVIRONMENT, attributes };
            }
            case 2: // pairlist
            case 3: // function
            case 5: // promise
            case 6: // call
            case 17: // ...
                return yield* this.pairs(flags, inner, type === 2 ? role : 'skip', role === 'all');
            case 238:
                return yield* this.compact(inner, role);
        }

        if (!skip && role !== 'all') this.keptObjects++;
        const objectsBefore = this.keptObjects;
        const stringsBefore = this.keptStrings;
        const attributeStringsBefore = this.keptAttributeStrings;
        let value: RValue;
        switch (type) {
            case 22: // external pointer
                this.refer(POINTER);
                yield* this.item(inner, 'skip');
                yield* this.item(inner, 'skip');
                value = POINTER;
                break;
            case 23: // weak reference
                value = this.refer(POINTER);
                break;
            case 7:
            case 8: // built-in function
                this.characters(this.integer());
                value = FUNCTION;
                break;
            case 9: // a string on its own
                value = { type: 'character', values: [this.string(flags)] };
                break;
            case 10:
                if (skip) yield* this.skipNumbers(4);
                value = skip ? NULL : { type: 'logical', values: yield* this.integers() };
                break;
            case 13:
                if (skip) yield* this.skipNumbers(4);
                value = skip ? NULL : { type: 'integer', values: yield* this.integers() };
                break;
            case 14:
                if (skip) yield* this.skipNumbers(8);
                value = skip ? NULL : { type: 'double', values: yield* this.doubles(1) };
                break;
            case 15:
                if (skip) yield* this.skipNumbers(16, 2);
                value = skip ? NULL : { type: 'complex', values: yield* this.doubles(2) };
                break;
            case 16: {
                const values = yield* this.strings(role);
                value = values === undefined ? DROPPED : { type: 'character', values };
                break;
            }
            case 19:
            case 20: {
                const length = this.vectorLength(4);
                const values: RValue[] = [];
                const itemRole = type === 20 ? 'skip' : ROLE_INSIDE[role];
                for (let index = 0; index < length; index++) {
                    const keep = itemRole === 'all' || (itemRole !== 'skip' && index < MAX_TABLE_LIST_ITEMS && this.keptObjects < MAX_OBJECTS);
                    const item = yield* this.item(inner, keep ? itemRole : 'skip');
                    if (keep) values.push(item);
                }
                value = type === 19 ? { type: 'list', length, values } : LANGUAGE;
                break;
            }
            case 21:
                this.integer();
                yield* this.bytecode(inner);
                value = FUNCTION;
                break;
            case 24:
                if (skip) yield* this.skipNumbers(1);
                value = skip ? NULL : { type: 'raw', values: yield* this.rawBytes() };
                break;
            case 25:
                value = S4;
                break;
            default:
                throw new RDataError('unsupported', `it holds an object of an unknown type (${type})`);
        }
        let attributes = (flags & HAS_ATTRIBUTES) === 0 ? undefined : yield* this.attributes(inner, role);
        if (skip) return NULL;
        if (!canBeShown(value, role, attributes)) {
            this.keptObjects = objectsBefore;
            this.keptStrings = stringsBefore;
            this.forgetAttributes(attributeStringsBefore);
            value = withoutValues(value);
            attributes = describing(attributes);
        }
        // An S4 object's slots are attributes. One built on a list or a vector
        // keeps its type, but only its own class knows what it means.
        if ((flags >> LEVELS_SHIFT & S4_OBJECT) !== 0 && type !== 25 && type !== 19) {
            return attributes === undefined ? S4 : { ...S4, attributes };
        }
        return attributes === undefined ? value : { ...value, attributes };
    }

    /** A linked list, read along its links rather than into them; `whole` keeps its attributes. */
    private *pairs(firstFlags: number, depth: number, role: Role, whole: boolean): Task<RValue> {
        const tags: (string | undefined)[] = [];
        const values: RValue[] = [];
        const firstType = firstFlags & 0xff;
        let attributes: RAttributes | undefined;
        for (let flags = firstFlags, first = true; ; first = false) {
            // The first link's are the list's.
            const kept = first && whole;
            const own = (flags & HAS_ATTRIBUTES) === 0 ? undefined : yield* this.attributes(depth, kept ? 'all' : 'skip');
            if (kept) attributes = own;
            const tag = (flags & HAS_TAG) !== 0 ? yield* this.item(depth, 'skip') : undefined;
            const name = tag?.type === 'symbol' ? tag.name : undefined;
            const keep = role === 'links' ? KEPT_ATTRIBUTES.has(name)
                : role === 'all' || role === 'info' || (role === 'named' && this.keptObjects < MAX_OBJECTS);
            const value = yield* this.item(depth, keep ? ROLE_INSIDE[role] : 'skip');
            if (keep) {
                tags.push(name);
                values.push(value);
            }
            // The rest: another link, or whatever ends the list.
            const next = this.peek() & 0xff;
            if (![2, 3, 5, 6, 17].includes(next)) {
                yield* this.item(depth, 'skip');
                break;
            }
            flags = this.integer();
        }
        const value: RValue = firstType === 3 ? FUNCTION : firstType !== 2 ? LANGUAGE : { type: 'pairlist', tags, values };
        return attributes === undefined ? value : { ...value, attributes };
    }

    /** The flags of the next item, which stays to be read. */
    private peek(): number {
        const at = this.at;
        const flags = this.integer();
        this.at = at;
        return flags;
    }

    /** A vector R stored in a form of its own (ALTREP). */
    private *compact(depth: number, role: Role): Task<RValue> {
        const skip = role === 'skip';
        const objectsBefore = this.keptObjects;
        const stringsBefore = this.keptStrings;
        const attributeStringsBefore = this.keptAttributeStrings;
        const info = yield* this.item(depth, skip ? 'skip' : 'info');
        // What a vector is kept for depends on the class its wrapper has.
        const state = yield* this.state(depth, role === 'item' || role === 'object' ? 'wrapped' : role);
        const attributes = yield* this.attributes(depth, role);
        if (skip) return NULL;
        const [name, , type] = info.type === 'pairlist' ? info.values : [];
        const value = compactValue(
            name?.type === 'symbol' ? name.name : '',
            type?.type === 'integer' ? type.values[0] : undefined,
            state,
        );
        if (!canBeShown(value, role, attributes)) {
            this.keptObjects = objectsBefore;
            this.keptStrings = stringsBefore;
            this.forgetAttributes(attributeStringsBefore);
            return { ...withoutValues(value), attributes: describing(attributes) };
        }
        // The wrapper's, and not those of the vector it wraps.
        return { ...value, attributes };
    }

    /** What stands for the vector: itself, or a list or a pair with it first and what R notes of it second. */
    private *state(depth: number, role: Role): Task<readonly RValue[]> {
        const flags = this.peek();
        const type = flags & 0xff;
        if (type !== 2 && type !== 19) return [yield* this.item(depth, role)];
        this.integer();
        const values: RValue[] = [];
        if (type === 19) {
            const length = this.vectorLength(4);
            for (let index = 0; index < length; index++) {
                const value = yield* this.item(depth, index === 0 ? role : 'skip');
                if (index === 0) values.push(value, NULL);
            }
            if ((flags & HAS_ATTRIBUTES) !== 0) yield* this.attributes(depth, 'skip');
            return values;
        }
        if ((flags & HAS_ATTRIBUTES) !== 0) yield* this.attributes(depth, 'skip');
        if ((flags & HAS_TAG) !== 0) yield* this.item(depth, 'skip');
        return [yield* this.item(depth, role), yield* this.item(depth, role === 'skip' ? 'skip' : 'attribute')];
    }

    private *bytecode(depth: number, onNewStack = false): Task<void> {
        if (depth % DEPTH_PER_STACK === 0 && !onNewStack) {
            if (depth > MAX_DEPTH) throw tooDeep();
            yield this.bytecode(depth, true);
            return;
        }
        yield* this.item(depth, 'skip');
        for (let count = this.integer(); count > 0; count--) {
            const type = this.integer();
            if (type === 21) yield* this.bytecode(depth + 1);
            else yield* this.bytecodeConstant(type, depth + 1);
        }
    }

    private *bytecodeConstant(firstType: number, depth: number, onNewStack = false): Task<void> {
        if (depth % DEPTH_PER_STACK === 0 && !onNewStack) {
            if (depth > MAX_DEPTH) throw tooDeep();
            yield this.bytecodeConstant(firstType, depth, true);
            return;
        }
        for (let type = firstType; ; type = this.integer()) {
            if (type === 243) {
                this.integer();
                return;
            }
            if (type === 244) {
                this.integer();
                type = this.integer();
            }
            if (![2, 6, 239, 240].includes(type)) {
                yield* this.item(depth, 'skip');
                return;
            }
            if (type >= 239) yield* this.item(depth, 'skip');
            yield* this.item(depth, 'skip');
            yield* this.bytecodeConstant(this.integer(), depth + 1);
        }
    }
}

/** R's `NA` among doubles: a NaN whose lower half is 1954. */
const NA_DOUBLE_BITS = 0x7ff00000000007a2n;

const ESCAPES: ReadonlyMap<number, number> = new Map(
    ([['n', '\n'], ['t', '\t'], ['v', '\v'], ['b', '\b'], ['r', '\r'], ['f', '\f'], ['a', '\x07']] as const)
        .map(([name, character]) => [name.charCodeAt(0), character.charCodeAt(0)]),
);

function hasClass(attributes: RAttributes | undefined, name?: string): boolean {
    const classes = attributes?.get('class');
    // One that R left as numbers names no class this looks for.
    if (name === undefined) return classes?.type === 'character' || classes?.type === 'numberText';
    return classes?.type === 'character' && classes.values.includes(name);
}

/**
 * Whether a value read as `role` has values a table could come of, now that
 * its attributes are known: only a data frame has columns, only a list of the
 * file's own has tables, and a vector is one only with dimensions.
 */
function canBeShown(value: RValue, role: Role, attributes: RAttributes | undefined): boolean {
    if (role !== 'object' && role !== 'item') return true;
    if (value.type === 'list') {
        if (hasClass(attributes, 'data.frame')) return true;
        return role === 'object' && !hasClass(attributes) && value.values.some((item) =>
            hasClass(item.attributes, 'data.frame') || item.attributes?.has('dim') === true);
    }
    // An item may yet be a column of a data frame.
    return role === 'item' || attributes?.has('dim') === true;
}

/** The attributes that say what a value that is not shown is. */
function describing(attributes: RAttributes | undefined): RAttributes | undefined {
    return attributes && new Map([...attributes].filter(([name]) => name === 'class' || name === 'dim'));
}

function withoutValues(value: RValue): RValue {
    switch (value.type) {
        case 'logical':
        case 'integer':
            return { ...value, values: new Int32Array() };
        case 'double':
        case 'complex':
            return { ...value, values: new Float64Array() };
        case 'raw':
            return { ...value, values: new Uint8Array() };
        case 'character':
        case 'list':
            return { ...value, values: [] };
        default:
            return value;
    }
}

/** R's own numbers for the types of vector. */
const TYPE_NUMBERS: Readonly<Partial<Record<RValue['type'], number>>> = {
    logical: 10, integer: 13, double: 14, complex: 15, character: 16, list: 19, raw: 24,
};

/** The vector a class of ALTREP makes of its state. */
function compactValue(name: string, type: number | undefined, [state, info]: readonly RValue[]): RValue {
    const unknown = other('unknown', `a vector stored as ${name === '' ? 'an unknown kind' : name}`);
    if (name === 'compact_intseq' || name === 'compact_realseq') {
        if (state?.type !== 'double' && state?.type !== 'integer') return unknown;
        const [length, start, step] = state.values;
        if (!Number.isSafeInteger(length) || length < 0 || !Number.isFinite(start) || !Number.isFinite(step)) {
            throw endsEarly();
        }
        return { type: 'sequence', of: name === 'compact_intseq' ? 'integer' : 'double', length, start, step };
    }
    if (state === undefined) return unknown;
    if (name === 'deferred_string') {
        if (state.type !== 'integer' && state.type !== 'double' && state.type !== 'sequence') return unknown;
        const mark = info?.attributes?.get('OutDec');
        return {
            type: 'numberText',
            numbers: state,
            scipen: info?.type === 'integer' ? info.values[0] ?? 0 : 0,
            // R uses 9 bytes of it at most, and it is written into every number.
            decimalMark: Buffer.from((mark?.type === 'character' ? mark.values[0] : null)?.slice(0, 9) ?? '.').toString('utf8', 0, 9),
        };
    }
    // R's own wrappers pair the vector with notes on it. A package's class, as
    // arrow's, can only be taken at its word when it wrote the vector itself.
    if (name.startsWith('wrap_')) return state;
    return info === undefined && type !== undefined && TYPE_NUMBERS[state.type] === type ? state : unknown;
}

/** What a file holds, by what `save()` named it, or one object with no name. */
export interface Unserialized {
    readonly format: 'rds' | 'rda';
    readonly objects: { readonly name: string; readonly value: RValue }[];
    readonly unknownEncoding: string | undefined;
}

const RDA_HEADER = /^RD([XAB])([123])\n/u;

/** Read the decompressed bytes of an .rds or .rda file, told apart by what they hold. */
export function* unserialize(bytes: Buffer, tablesOnly: boolean): Task<Unserialized> {
    const header = RDA_HEADER.exec(bytes.toString('latin1', 0, 5));
    if (header !== null && (header[1] === 'B' || header[2] === '1')) {
        throw new RDataError('unsupported', 'it was saved by a version of R too old to read');
    }
    const reader = new Unserializer(bytes, header === null ? 0 : 5, tablesOnly);
    const value = yield* reader.read(!tablesOnly ? 'all' : header !== null ? 'named' : 'object');
    const { unknownEncoding } = reader;
    if (header === null) return { format: 'rds', objects: [{ name: '', value }], unknownEncoding };
    if (value.type !== 'pairlist' && value.type !== 'null') throw endsEarly();
    const objects = value.type === 'null' ? [] : value.values.map((object, index) => ({ name: value.tags[index] ?? '', value: object }));
    return { format: 'rda', objects, unknownEncoding };
}
