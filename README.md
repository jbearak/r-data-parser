# r-data-parser

Read R data files in Node: `.rds`, as `saveRDS()` writes, and `.rda` or
`.RData`, as `save()` does. R isn't needed, there are no dependencies, and
nothing in a file is ever run.

## Install

It isn't on npm. Each version is a file attached to its
[GitHub release](https://github.com/jbearak/r-data-parser/releases), which npm
and Bun install from its URL:

```sh
npm install https://github.com/jbearak/r-data-parser/releases/download/v1.0.0/jbearak-r-data-parser-1.0.0.tgz
```

It needs Node 22.2 or later, or Bun.

## Use

```ts
import { readFileSync } from 'node:fs';
import { classesOf, isVector, readRData } from '@jbearak/r-data-parser';

const { objects } = readRData(readFileSync('survey.rds'));
const [{ value }] = objects;

if (value.type === 'list' && classesOf(value).includes('data.frame')) {
    const names = value.attributes?.get('names');
    console.log(names?.type === 'character' ? names.values : []); // [ 'age', 'group' ]
}
```

`readRData()` returns the file's `format` and its `objects`. An `.rds` file
holds one, with no name. An `.rda` file holds any number, each with its name.

`readRDataAsync()` reads the same, letting other events in as it goes. Give it
`pause` to say how, or to stop by throwing.

Both take these options:

| Option | What it does |
| --- | --- |
| `keep: 'tables'` | Keeps data frames and matrices, on their own or in a plain list, for files that hold more than fits in memory beside them. Of anything else, count only on its type, and on the class and dimensions of a vector or a list: its values may be left out. |
| `maxBytes` | The most bytes the file may hold once decompressed. 1 GiB unless given. |

### What you get

Each value has a `type`, and `attributes` by name where it has any. A data frame
is a `list` whose class is `data.frame`. A factor is an `integer` with `levels`.

| `type` | `values` |
| --- | --- |
| `logical`, `integer` | An `Int32Array`. `NA` is `NA_INTEGER`, and `TRUE` is 1. |
| `double` | A `Float64Array`. `isNA(values, i)` tells `NA` from `NaN`, and `naTag(values, i)` gives the letter of a tagged `NA`, as haven reads from Stata. |
| `complex` | A `Float64Array` of each value's real and imaginary part in turn. |
| `character` | An array of strings, with null for `NA`. |
| `raw` | A `Uint8Array`. |
| `list`, `pairlist` | An array of values. A list's names are its `names` attribute, and a pairlist's are `tags`. |
| `sequence` | None. R stores `1:n` as three numbers, however long it is, so check `length` before you fill an array. |
| `numberText` | None. R stores `as.character(1:n)` as the numbers until something uses it. |
| `null`, `symbol` | None. |
| `other` | None. `kind` says what it is: a function, an environment, a formula or other code, an S4 object, a pointer, or a vector stored by a package in a form only it reads. |

`isVector()`, `vectorLength()`, `numberAt()` and `textAt()` work on a vector
however it's stored, so most code needn't know of the last two kinds.

`formatG()`, `formatFixed()` and `formatExponential()` write a number as C's
`%g`, `%f` and `%e`, and `numberText()` as R's `as.character()`.

Classes aren't interpreted. A `Date` is its number of days, and bit64's
`integer64` is a `double` whose bits are the integer.

### When a file can't be read

Both functions throw an `RDataError`. Its `code` says why, and its `message` is
a clause to put after a colon.

| `code` | Why |
| --- | --- |
| `not-r-data` | `saveRDS()` or `save()` didn't write it. |
| `damaged` | It's damaged or cut short. |
| `unsupported` | It's from before R 1.4.0, or in a form that isn't read, as from `serialize(xdr = FALSE)`. |
| `too-large` | It holds more than `maxBytes`, or more than 2,000,000 objects or 50,000,000 strings. With `keep: 'tables'`, objects and strings past those limits are left out instead. |

### What it reads

- Files compressed with gzip, bzip2, xz or zstd, or not at all. Node reads zstd
  from 22.15.
- Versions 2 and 3 of R's format, in binary, and as text (`ascii = TRUE`).
- Vectors that R or a package stores in a form of its own (ALTREP), where the
  file holds the values.
- Text in UTF-8, Latin-1, or the encoding the file names. If that isn't
  known, `unknownEncoding` names it, and some text may be wrong.

An xz file's checksum is checked where it's a CRC32, which R writes, and not
where it's one of the others that the `xz` program writes.

## Development

```sh
npm ci
npm run build
npm test          # and npm run test:bun
```

The tests compare each fixture with R's own reading of it, bit by bit.
`test/fixtures/make.R` writes the fixtures. With R installed, compare any
other files the same way:

```sh
node scripts/compare.mjs some-folder other.rds
Rscript scripts/random.R some-folder 500 1   # random files to compare
```

To release, set the version in `package.json`, and once that's on main, push a
tag `v<version>`. A workflow builds and tests it, and makes the GitHub release.

[Table Viewer](https://github.com/jbearak/table-viewer) and
[Manuscript Markdown](https://github.com/jbearak/manuscript-markdown) read R
files with this package.

## License

GPL-3.0
