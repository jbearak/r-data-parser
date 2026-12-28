# AGENTS.md

A reader of R's `.rds` and `.rda` files, in TypeScript for Node and Bun, with no
dependencies. README.md says what it does.

- `src/decompress.ts`: gzip and zstd through Node, and bzip2 and xz here.
- `src/unserialize.ts`: R's serialization format, after `src/main/serialize.c` in R.
- `src/task.ts`: the parser is generators that yield where they may pause, so
  one copy of it serves `readRData()` and `readRDataAsync()`. Work that can be
  long must yield.
- `src/values.ts`, `src/numbers.ts`: what comes out, and numbers as text.

## Rules

- R is the oracle: `test/fixtures/expected.jsonl` is what R reads, never what
  this package gives. Check a change to the parser with `scripts/compare.mjs`,
  on `scripts/random.R`'s files and on real ones.
- A file is untrusted. Bound what it can make this keep, fail only with an
  `RDataError`, and never run anything it holds.
- Say what an error is, never which app is asking: the apps add that.
- Classes aren't interpreted here. How a `Date` or a label shows is the apps'.

## Publishing

Push a release tag only when the user asks for a release. Never publish to npm
without the user's approval.
