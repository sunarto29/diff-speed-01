[![make.fun · diff-speed-01-run-20261126](https://make.fun/badge/diff-speed-01-run-20261126.svg)](https://make.fun/bounty/diff-speed-01-run-20261126?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)
[![rank](https://make.fun/badge/diff-speed-01-run-20261126/sunarto29/diff-speed-01/rank.svg)](https://make.fun/bounty/diff-speed-01-run-20261126/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)
[![reward](https://make.fun/badge/diff-speed-01-run-20261126/sunarto29/diff-speed-01/reward.svg)](https://make.fun/bounty/diff-speed-01-run-20261126?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)

# diff-speed-01

A faster drop-in for make.fun's own makefun-diff 1.0.0: `solve.js` answers
every case exactly as makefun-diff does, in much less CPU time.

Bounty: https://make.fun/bounty/diff-speed-01-run-20261126

## What it does

`run(input)` takes `{ old, new }`, two texts, and returns makefun-diff's own
patch of them as one JSON string: a header line
`makefun-diff/1 old=N new=M hunks=H deleted=D inserted=I`, then each hunk's
`@ os ol ns nl` line and its `=` / `-` / `+` lines, with up to 3 kept lines
of context and runs at most 6 kept lines apart sharing a hunk. Lines are cut
after every `\n`; a line that ends its text with no newline is written with
one and followed by a `%` line. Identical texts are the header alone.

The edit script is Myers's greedy search with makefun-diff's tie-break: the
common prefix kept, then the common suffix of what is left, then the search
from the first lines, keeping on each diagonal the path reaching furthest
into the old text and, when a deletion and an insertion reach the same point,
the deletion's, never moving past either text's end, pruning no edge
diagonal, and following every run of equal lines as far as it goes.

## Why it is faster

The reference builds a linked list of path components for every diagonal at
every depth, allocating millions of small objects. This file does the same
search without them:

- **Lines are interned.** Each text is split once and every distinct line
  becomes one small integer id, so the search compares integers instead of
  strings. A bare last line gets the complement of its id, so it can only
  ever equal the other text's bare last line with the same content.
- **No path objects.** The search keeps, per depth, one `Int32Array` of the
  furthest old-line count reached on each diagonal, and rebuilds the single
  winning path afterwards by walking those arrays back down with the same
  tie-break the forward search used. Same diagonals, same choices, same
  script.
- **Banded by a proven bound.** A greedy common subsequence of the middle
  is a real script, so its length bounds the true distance from above, and
  any shortest path sits within that many diagonals of the end diagonal.
  Diagonals outside the band can never be on it and are never visited. If
  the banded search ever failed to reach the end, it falls back to the
  unbanded search.

Nothing is cached from one case to the next; every call tokenizes and
searches from scratch with fresh tables.

## Layout

- `solve.js` — the implementation; `run(input)` is the entry point.
- `main.ts` — the harness driver (the house driver, kept as shipped): reads
  every case from `/input/cases.json`, answers each alone with `run`, and
  writes `/output/answers.json`.
- `package.json` — `{"type": "module"}`.

## Local check

```sh
MAKEFUN_INPUT_DIR=bench MAKEFUN_OUTPUT_DIR=bench/out node main.ts
```

with `bench/cases.json` holding the practice cases, then compare
`bench/out/answers.json` with the kit's `practice/reference/expected.json`.
On the practice set this entry answers all 4 cases identically to the
reference and runs in a fraction of the reference's CPU time.

## License

MIT. See `LICENSE`.
