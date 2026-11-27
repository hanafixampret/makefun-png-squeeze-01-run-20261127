[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/hanafixampret/makefun-png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/hanafixampret/makefun-png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

# PNG Squeeze

Lossless PNG re-encoder: squeezes 1280x720 screenshots into the smallest PNG
possible. One program (`main.ts`, Node 22, no dependencies) answers a whole
set of 8 instances in one run.

How it works, per image:

1. Decode to RGBA (general PNG decoder: colour types 0/2/3/4/6, all filters).
2. Analyse the image: opaque? grey? at most 256 colours? a single
   transparent key value?
3. Screen colour-type forms (palette by count / by luminance, grey /
   grey+alpha, RGB / RGBA, tRNS key instead of an alpha channel) and filter
   choices (fixed 0-4, per-row minimum-sum, fewest-distinct-pairs, brute
   force by actual zlib cost of each row after its 32 KiB of history),
   each weighed by zlib level 6; smallest wins.
4. Write the winner with an optimal-parsing deflate of our own
   (hash-chain LZ77, shortest-path parse, two cost-model passes, per-block
   Huffman tables, dynamic-vs-fixed choice per block), falling back to
   zlib level 9 when that is smaller.

Practice set (kit): **722,882 / 1,000,000** in ~34 s (house baseline
fixed-paeth: 420,399; scale: 666,667).

Run it the way the grader does:

```sh
node main.ts            # reads /input/<id>/image.png, writes /output/<id>/image.png
```
