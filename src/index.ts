import { type Buffer, constants } from 'node:buffer';
import { decompress, decompressAsync } from './decompress';
import { run, runInSlices, timedPause } from './task';
import { unserialize } from './unserialize';
import type { RValue } from './values';

export { RDataError, type RDataErrorCode } from './error';
export { formatExponential, formatFixed, formatG, numberText } from './numbers';
export {
    classesOf, isNA, isVector, NA_INTEGER, naTag, numberAt, textAt, vectorLength,
    type RAttributes, type RCharacter, type RComplex, type RDouble, type RInteger, type RList, type RLogical,
    type RNumbers, type RNumberText, type ROther, type ROtherKind, type RPairlist, type RRaw, type RSequence,
    type RValue, type RVector,
} from './values';

export interface ReadOptions {
    /**
     * `all`, the default, keeps everything that is data, and refuses a file
     * that holds too many objects or strings to keep.
     *
     * `tables` keeps data frames and matrices, those in a plain list too, with
     * the attributes that say how they show, so that a table beside a great
     * many objects can be read. Of anything else, count only on its type, and
     * on the class and dimensions of a vector or a list: its values may be
     * left out. Limits then drop what is past them:
     * a list can have fewer `values` than its `length`, and strings can be an
     * `other` value of kind `dropped`.
     */
    readonly keep?: 'all' | 'tables';
    /** The most bytes the file may hold once decompressed, as all of them are in memory at once: 1 GiB unless given. */
    readonly maxBytes?: number;
}

export interface AsyncReadOptions extends ReadOptions {
    /**
     * Called every so often, after at most a few milliseconds of most work, and
     * waited for: to let other events in, or, by throwing, to stop. Without it,
     * other events are let in every 8 ms.
     */
    readonly pause?: () => void | Promise<void>;
}

export interface RDataObject {
    /** The name save() gave it, or none in an .rds file. */
    readonly name: string;
    readonly value: RValue;
}

export interface RDataFile {
    /** What the file is, told by its contents: `rds` holds one object, as saveRDS() writes, and `rda` any number, as save() does. */
    readonly format: 'rds' | 'rda';
    readonly objects: readonly RDataObject[];
    /** The encoding the file says its text is in, when that is unknown here and some text, read as UTF-8 or Latin-1, may be wrong. */
    readonly unknownEncoding?: string;
}

const MAX_BYTES = 1024 * 1024 * 1024;
/** The limit asked for, which can be no more than a buffer holds. */
const limitOf = ({ maxBytes = MAX_BYTES }: ReadOptions) => Math.min(maxBytes, constants.MAX_LENGTH);

const parse = (bytes: Buffer, { keep = 'all' }: ReadOptions) => unserialize(bytes, keep === 'tables');

/** Read an .rds or .rda file's bytes. Throws an `RDataError` when they cannot be read. */
export function readRData(file: Uint8Array, options: ReadOptions = {}): RDataFile {
    return run(parse(decompress(file, limitOf(options)), options));
}

/** As `readRData`, but letting other events in as it goes. */
export async function readRDataAsync(file: Uint8Array, options: AsyncReadOptions = {}): Promise<RDataFile> {
    const pause = options.pause ?? timedPause();
    return runInSlices(parse(await decompressAsync(file, limitOf(options), pause), options), pause);
}
