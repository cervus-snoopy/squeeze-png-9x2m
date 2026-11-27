# PNG Squeeze — lossless PNG re-encoder

[![png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/cervus-snoopy/squeeze-png-9x2m/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/cervus-snoopy/squeeze-png-9x2m/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A single Node 22 program (`main.ts`, standard library only) that re-encodes
8 screenshots (1280x720 RGBA) into the smallest possible lossless PNGs.

How it works: decode PNG, screen every exact form (palette count / luminance /
nearest, grey, RGB, RGBA, tRNS-key) across every filter (fixed 0/1/2/4, minsum,
pairs, brute) with zlib-9, then run a self-written optimal-parse DEFLATE
(hash-chain LZ77, DP parse, length-limited dynamic Huffman, 256 KiB blocks,
2 passes) and write PNGs with only IHDR/PLTE/tRNS/IDAT/IEND chunks.

Results on the kit's practice set (official scorer): **697,518** — above the
house fixed-paeth baseline (420,399), below the champion bar (789,307), so this
entry was archived as a repo only and not submitted. Output is deterministic
(byte-identical across runs) and runs in ~34 s CPU for all 8 instances.

## Run it

```sh
MAKEFUN_INPUT_DIR=<dir with 8 PNGs> MAKEFUN_OUTPUT_DIR=<out> node main.ts
```

Built for the [png-squeeze-01-run-20261127](https://make.fun/bounty/png-squeeze-01-run-20261127) bounty on make.fun.
