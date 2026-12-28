// Checks what this package reads of .rds and .rda files against what R does:
//   node scripts/compare.mjs file-or-folder ...
// Needs Rscript, with jsonlite. Run `npm run build` first.
import { spawnSync } from 'node:child_process';
import { createReadStream, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { isDeepStrictEqual } from 'node:util';
import { readRData, readRDataAsync } from '../dist/index.js';
import { describe } from '../test/describe.mjs';

const files = process.argv.slice(2).flatMap((name) => statSync(name).isDirectory()
    ? readdirSync(name, { recursive: true }).filter((file) => /\.(?:rds|rda)$/i.test(file)).map((file) => resolve(name, file))
    : [resolve(name)]);
const folder = mkdtempSync(join(tmpdir(), 'r-data-'));
const counts = { same: 0, different: 0, 'neither reads': 0, 'only R reads': 0, 'only this reads': 0 };
try {
    writeFileSync(join(folder, 'files.txt'), files.join('\n') + '\n');
    const out = join(folder, 'out.jsonl');
    const run = spawnSync('Rscript', [new URL('describe.R', import.meta.url).pathname, out, join(folder, 'files.txt')], { stdio: ['ignore', 'inherit', 'inherit'] });
    if (run.status !== 0) throw new Error(`Rscript ended with status ${run.status}`);
    for await (const line of createInterface({ input: createReadStream(out) })) {
        const { file, objects, error } = JSON.parse(line);
        let ours;
        let refusal;
        try {
            const bytes = readFileSync(file);
            ours = readRData(bytes);
            if (!isDeepStrictEqual(ours, await readRDataAsync(bytes))) throw new Error('readRDataAsync() reads otherwise');
        } catch (reason) {
            refusal = reason.message;
        }
        const what = objects && ours
            ? isDeepStrictEqual(ours.objects.map(({ name, value }) => ({ name, value: describe(value) })), objects) ? 'same' : 'different'
            : objects ? 'only R reads' : ours ? 'only this reads' : 'neither reads';
        counts[what]++;
        if (!['same', 'neither reads'].includes(what)) console.log(`${what}: ${file}${refusal ?? error ? ` (${refusal ?? error})` : ''}`);
    }
} finally {
    rmSync(folder, { recursive: true, force: true });
}
console.log(counts);
process.exitCode = counts.different + counts['only R reads'] > 0 ? 1 : 0;
