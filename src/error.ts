/**
 * Why a file could not be read:
 * - `not-r-data`: R's saveRDS() or save() did not write it.
 * - `damaged`: it is damaged, or cut short.
 * - `unsupported`: it is in a form this package does not read.
 * - `too-large`: it holds more than the limits allow.
 */
export type RDataErrorCode = 'not-r-data' | 'damaged' | 'unsupported' | 'too-large';

/** What reading throws. Its message is a clause to follow a colon, as in "it is damaged or incomplete". */
export class RDataError extends Error {
    readonly code: RDataErrorCode;

    constructor(code: RDataErrorCode, message: string) {
        super(message);
        this.name = 'RDataError';
        this.code = code;
    }
}
