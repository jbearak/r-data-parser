import { numberText } from './numbers';

/** Attributes by name. */
export type RAttributes = ReadonlyMap<string, RValue>;

interface Attributed {
    readonly attributes?: RAttributes;
}

/** `TRUE` is 1, `FALSE` 0 and `NA` `NA_INTEGER`. */
export type RLogical = Attributed & { readonly type: 'logical'; readonly values: Int32Array };

/** `NA` is `NA_INTEGER`. A factor is one, with the attributes `levels` and `class`. */
export type RInteger = Attributed & { readonly type: 'integer'; readonly values: Int32Array };

/** `NA` is a NaN that `isNA()` tells from others. bit64's `integer64` is one whose bits are the integer. */
export type RDouble = Attributed & { readonly type: 'double'; readonly values: Float64Array };

/** The real and the imaginary part of each value in turn. */
export type RComplex = Attributed & { readonly type: 'complex'; readonly values: Float64Array };

/** `NA` is null. */
export type RCharacter = Attributed & { readonly type: 'character'; readonly values: readonly (string | null)[] };

export type RRaw = Attributed & { readonly type: 'raw'; readonly values: Uint8Array };

/**
 * `1:n` and the like, which R stores as three numbers however long it is: a
 * small file can hold one of any length. `numberAt()` gives its values.
 */
export type RSequence = Attributed & {
    readonly type: 'sequence';
    readonly of: 'integer' | 'double';
    readonly length: number;
    readonly start: number;
    readonly step: number;
};

/** `as.character(1:n)` and the like, which R leaves as numbers until they are used. `textAt()` gives its values. */
export type RNumberText = Attributed & {
    readonly type: 'numberText';
    readonly numbers: RNumbers;
    /** R's options `scipen` and `OutDec` when the text was made. */
    readonly scipen: number;
    readonly decimalMark: string;
};

/** A list. A data frame is one, with the attributes `names`, `row.names` and `class`. */
export type RList = Attributed & {
    readonly type: 'list';
    /** With `keep: 'tables'` there can be fewer `values` than this. */
    readonly length: number;
    readonly values: readonly RValue[];
};

/** A linked list, with the name of each value that has one. */
export type RPairlist = Attributed & {
    readonly type: 'pairlist';
    readonly tags: readonly (string | undefined)[];
    readonly values: readonly RValue[];
};

/**
 * What an `other` value is:
 * - `function`, `environment`, and `language` (a call, a formula or an expression)
 * - `s4`: an S4 object that is not a list
 * - `pointer`: an external pointer or a weak reference
 * - `unknown`: a vector that a package stored in a form only it can read
 * - `dropped`: with `keep: 'tables'`, strings past the most that are kept
 */
export type ROtherKind = 'function' | 'environment' | 'language' | 's4' | 'pointer' | 'unknown' | 'dropped';

/** What is not data, or cannot be read: its contents are read past, and its class may be in `attributes`. */
export type ROther = Attributed & {
    readonly type: 'other';
    readonly kind: ROtherKind;
    /** What it is, in words, as in "a function". */
    readonly description: string;
};

export type RValue =
    | (Attributed & { readonly type: 'null' })
    | (Attributed & { readonly type: 'symbol'; readonly name: string })
    | RLogical | RInteger | RDouble | RComplex | RCharacter | RRaw | RSequence | RNumberText
    | RList | RPairlist | ROther;

/** Integers or doubles, however they are stored. */
export type RNumbers = RInteger | RDouble | RSequence;

/** Any vector but a list. */
export type RVector = RLogical | RNumbers | RComplex | RCharacter | RRaw | RNumberText;

/** R's `NA` in a logical or integer vector. */
export const NA_INTEGER = -0x80000000;

/** Whether a value is a vector other than a list. */
export function isVector(value: RValue): value is RVector {
    switch (value.type) {
        case 'logical':
        case 'integer':
        case 'double':
        case 'complex':
        case 'character':
        case 'raw':
        case 'sequence':
        case 'numberText':
            return true;
        default:
            return false;
    }
}

/** How many values a vector has. */
export function vectorLength(vector: RVector): number {
    if (vector.type === 'sequence') return vector.length;
    if (vector.type === 'numberText') return vectorLength(vector.numbers);
    return vector.type === 'complex' ? vector.values.length / 2 : vector.values.length;
}

/** The number at `index`, from 0. A missing integer is `NA_INTEGER`. */
export function numberAt(vector: RNumbers, index: number): number {
    return vector.type === 'sequence' ? vector.start + index * vector.step : vector.values[index];
}

/** The text at `index`, from 0, or null for `NA`. */
export function textAt(vector: RCharacter | RNumberText, index: number): string | null {
    if (vector.type === 'character') return vector.values[index];
    const { numbers, scipen, decimalMark } = vector;
    const number = numberAt(numbers, index);
    if (numbers.type === 'integer' || (numbers.type === 'sequence' && numbers.of === 'integer')) {
        return number === NA_INTEGER ? null : String(number);
    }
    if (numbers.type === 'double' && isNA(numbers.values, index)) return null;
    const text = numberText(number, scipen);
    return decimalMark === '.' ? text : text.replace('.', () => decimalMark);
}

/** The low half of a double's bits, where R marks `NA` with 1954. */
function lowBits(values: Float64Array, index: number): number {
    return new DataView(values.buffer, values.byteOffset + index * 8, 8).getUint32(0, true);
}

/** Whether `values[index]` is `NA`, as opposed to `NaN`; R counts either as missing. */
export function isNA(values: Float64Array, index: number): boolean {
    return Number.isNaN(values[index]) && lowBits(values, index) === 1954;
}

/** The letter of a tagged `NA` (haven's `tagged_na("a")`, Stata's `.a`). */
export function naTag(values: Float64Array, index: number): string | undefined {
    if (!isNA(values, index)) return undefined;
    const tag = values.byteOffset + index * 8 + 4;
    const letter = new Uint8Array(values.buffer, tag, 1)[0];
    return letter >= 0x61 && letter <= 0x7a ? String.fromCharCode(letter) : undefined;
}

/** The most names read of a class: no real one has near as many, and a small file can give many values one of millions. */
const MAX_CLASSES = 1000;
/** The same of one that R left as numbers, which take longer to write. */
const MAX_NUMBER_CLASSES = 10;

/**
 * The names in a value's `class` attribute, or none: a plain vector's implicit class is not stored.
 * At most the first 1,000, or of names that R left as numbers, as in `class(x) <- as.character(1:2)`, the first 10.
 */
export function classesOf(value: RValue): readonly string[] {
    const classes = value.attributes?.get('class');
    if (classes?.type !== 'character' && classes?.type !== 'numberText') return [];
    const names = classes.type === 'character' ? classes.values.slice(0, MAX_CLASSES)
        : Array.from({ length: Math.min(vectorLength(classes), MAX_NUMBER_CLASSES) }, (_, index) => textAt(classes, index));
    return names.filter((name) => name !== null);
}
