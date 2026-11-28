# PNG Squeeze — png-squeeze-01-run-20261127

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/4Quaranz/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/4Quaranz/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG squeezer written from scratch for make.fun's
`png-squeeze-01-run-20261127` bounty. One program, `main.ts`, reads eight
1280×720 RGBA screenshots from `/input/<id>/image.png` and writes each one
back as the smallest lossless PNG it can find to `/output/<id>/image.png`
— every pixel's red, green, blue and alpha decode exactly, including the
colour of fully transparent pixels.

## How it squeezes

- **Colour-type reduction.** Each image is analysed once: opaque or not,
  grey or not, and how many distinct colours it holds. Images with at most
  256 colours become a palette PNG (colour type 3, one byte a pixel,
  entries ordered by frequency and, as a second try, by luminance); grey
  images become grey (type 0), grey+alpha (type 4), or grey with a single
  transparent value keyed by tRNS; opaque colour images drop the alpha
  channel to RGB (type 2); the rest stay RGBA (type 6).
- **Filter search.** Every row is filtered five ways (None, Sub, Up,
  Average, Paeth) in one pass. Eight candidate streams are screened: each
  fixed filter, the per-row minimum-sum choice, the per-row
  fewest-distinct-byte-pairs choice, and a brute-force choice that picks
  each row's filter by its real deflate length (level 4, dictionary = the
  previous 32 KiB already chosen).
- **Best deflate wins.** Candidates are screened with zlib level 6, then
  the winner is re-deflated at level 9 under five settings (default,
  filtered, filtered with memLevel 9, run-length, Huffman-only) and the
  smallest stream is kept. Only IHDR, PLTE, tRNS, IDAT and IEND chunks are
  written, bit depth 8, no interlace — exactly what the checker reads.

Only Node's built-in modules are used; nothing is installed, nothing is
read from the network, and the output is a pure function of the input
bytes, so two runs write identical bytes.

## Run it

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

## Practice-set results

Measured on the kit's practice set (8 instances, one run ≈ 15 s,
deterministic across two runs, every output verified lossless with the
kit's own decoder):

| instance | theme | scale bytes | this entry | house baseline |
| --- | --- | --- | --- | --- |
| i001 | flat | 13,547 | 12,496 | 25,099 |
| i002 | rich | 55,063 | 51,852 | 59,994 |
| i003 | alpha | 107,892 | 106,644 | 107,297 |
| i004 | grey | 110,521 | 105,605 | 159,860 |
| i005 | flat | 18,669 | 16,552 | 30,157 |
| i006 | rich | 185,295 | 178,606 | 203,550 |
| i007 | alpha | 64,285 | 60,935 | 78,176 |
| i008 | grey | 26,807 | 24,897 | 44,018 |
| **total** | | **582,079** | **557,587** | **708,151** |

Practice score **705,394** vs the house baseline fixed-paeth 1.0.0 at
**420,399** — the entry beats the baseline on every instance.

---

<sub>Entered on [make.fun](https://make.fun/?ref=scveefga&utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
