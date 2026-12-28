// Work that can stop part way, written once and run in two ways: to its end at
// once, or in slices with other events let in between them.

/**
 * A generator that yields nothing where it may pause, or another task to run
 * from an empty stack and be given the result of, as for objects nested deep
 * inside one another.
 */
export type Task<T> = Generator<Task<unknown> | undefined, T, unknown>;

/** Tasks begun and not ended, the one running last. */
class Running {
    private readonly stack: Task<unknown>[];
    private given: unknown;
    result: unknown;

    constructor(task: Task<unknown>) {
        this.stack = [task];
    }

    /** Run to the next pause; whether there is more to do. */
    step(): boolean {
        for (;;) {
            const next = this.stack[this.stack.length - 1].next(this.given);
            this.given = undefined;
            if (next.done === true) {
                this.stack.pop();
                if (this.stack.length === 0) {
                    this.result = next.value;
                    return false;
                }
                this.given = next.value;
            } else if (next.value === undefined) {
                return true;
            } else {
                this.stack.push(next.value);
            }
        }
    }
}

export function run<T>(task: Task<T>): T {
    const running = new Running(task);
    while (running.step());
    return running.result as T;
}

export async function runInSlices<T>(task: Task<T>, pause: () => void | Promise<void>): Promise<T> {
    const running = new Running(task);
    while (running.step()) await pause();
    return running.result as T;
}

/** How long work runs before it lets other events in, unless the caller says when. */
const SLICE_MS = 8;

/** A `pause` that lets other events in once a slice of time is spent. */
export function timedPause(): () => void | Promise<void> {
    let started = performance.now();
    return () => {
        if (performance.now() - started < SLICE_MS) return undefined;
        return new Promise((resolve) => {
            setImmediate(() => {
                started = performance.now();
                resolve();
            });
        });
    };
}
