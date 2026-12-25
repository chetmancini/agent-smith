# Local telemetry reader experiment

The [store](../../src/lib/store.ts) at `a4d3700` already seeks. Its scanner reads up to 64 KiB at a time from an open descriptor, stopping at the size observed when it opened the file. At that revision, rollup used `readEventsSince` to collect all accepted events before inserting them. The [current rollup](../../src/lib/rollup.ts) passes each event directly to prepared SQLite statements inside the same transaction as the byte cursor. The Blood reader remains a standalone prototype.

## Reproduce

Run from this directory with Bun and Blood installed. No real telemetry is needed. The benchmark creates up to 512 MiB of temporary data and the whole-file control can use several GiB of RAM.

```sh
blood test
blood check
blood lint
blood build -o telemetry
bun parity.ts
bun bench.ts
```

`./telemetry FILE BYTE_OFFSET` reports `count`, `skippedLines` and `nextOffset` as JSON. Add `--events` to print each accepted event before the summary. A missing file returns offset zero. If the file shrank below the requested offset, scanning restarts at zero. Only LF commits a line, including a blank or malformed one. An unfinished tail stays pending on disk even when it already parses as JSON. Memory for either streaming reader grows with the longest line.

[Parity checks](parity.ts) compare both TypeScript paths and Blood against explicit expected payloads, ordering, skip counts and byte offsets. Cases include CRLF, blank and invalid lines, nested metadata, time zone conversion, UTF-8 split across writes and blocks, a record over 128 KiB, repeated polls, append, truncation and a missing file. Blood targets the RFC 3339 timestamps emitted by the app. Its timestamp range, whitespace trimming and JSON decoder can differ from JavaScript on other inputs.

## Reader measurements

- **Whole** uses [the earlier whole-file algorithm](reader.ts) from `13ecec0` with the current parser and collects events.
- **Collect** uses the current seeking `readEventsSince`.
- **Stream** uses the same seeking TypeScript scanner and counts events as they arrive.
- **Blood** uses [positional reads](main.blood) with the same 64 KiB limit. It decodes the event fields and metadata, checks the timestamp, normalizes to UTC and counts accepted events.

Each MiB repeats 4,117 variable-length events, one malformed line and one blank line. The driver checks counts and final offsets on every invocation. A zero-length tail means a poll at EOF. File generation and compilation are outside the timer. The OS cache stays warm. Each cell shows **wall milliseconds / peak RSS in MiB**, taking independent medians of five fresh processes after one warm-up per case and rotating reader order. Bun measures spawn through exit with `performance.now()` and reports child `resourceUsage.maxRSS` in bytes. Times include startup and summary output. They exclude per-event output, SQLite work and any integration overhead.

Apple M4 Pro, 48 GiB RAM, macOS 26.5.2 arm64, Bun 1.5.0, Blood 0.0.22 (`609f4152`, default release build).

| File MiB | Tail MiB | Whole | Collect | Stream | Blood |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 128 | 0 | 25.76 / 145.66 | 14.38 / 17.00 | 14.19 / 17.02 | 2.21 / 1.63 |
| 128 | 8 | 43.60 / 182.36 | 35.84 / 47.33 | 32.48 / 38.05 | 9.74 / 1.73 |
| 128 | 128 | 295.54 / 725.41 | 332.26 / 348.36 | 274.37 / 62.11 | 118.10 / 1.73 |
| 512 | 0 | 45.68 / 529.72 | 14.20 / 17.00 | 14.72 / 17.02 | 2.40 / 1.63 |
| 512 | 8 | 76.19 / 566.44 | 35.25 / 47.72 | 34.15 / 38.19 | 10.88 / 1.73 |
| 512 | 512 | 1656.88 / 2597.83 | 1236.12 / 1275.39 | 1014.70 / 71.28 | 472.42 / 1.73 |

## Interpretation

Seeking in TypeScript made the 8 MiB tail cost roughly the same on either file. On the 512 MiB file, seeking and decoding in blocks cut peak RSS from 566 to 48 MiB for that tail. For a full scan, simply consuming events as they arrive reduced TypeScript peak RSS from 1,275 to 71 MiB.

Against streaming TypeScript, Blood ran 2.15× as fast on the full 512 MiB scan and used about 2.4% of its peak RSS. The 8 MiB tail saved 23 ms, of which the idle timings suggest about 12 ms may come from process startup. A long-running watcher already pays startup once.

## TypeScript rollup including SQLite

Run `bun rollup.ts` in this directory with Bun alone. The [driver](rollup.ts) loads 128 MiB into a fresh database, appends 8 MiB to the file and runs again, then polls at EOF. Each step starts a new Bun process and times the complete `rollupEvents` call through database close, including startup, schema setup, index maintenance, project inheritance, aggregate updates and commit. After each step the driver checks the returned counts and cursor, the stored offset and the event totals in all three tables outside the timer. The temporary log and database are removed at the end.

The table reports median wall milliseconds and median peak RSS in MiB from five paired trials. Both versions ran from the same directory with the same fixture, alternating which ran first. The only source change between runs was `src/lib/rollup.ts` (collecting version from `a4d3700` versus streaming).

| Workload | Collect ms | Stream ms | Collect RSS MiB | Stream RSS MiB |
| --- | ---: | ---: | ---: | ---: |
| Initial 128 MiB | 6059.76 | 6091.17 | 569.77 | 148.55 |
| Append 8 MiB | 1134.46 | 1082.39 | 111.48 | 94.31 |
| Poll at EOF | 22.99 | 21.03 | 19.22 | 19.34 |

Streaming reduced peak RSS by 74% on the initial load. Wall times varied more between trials than the difference between medians. For scale, the standalone TypeScript scanner processed the same 128 MiB in 274 ms, about 4.5% of the full rollup time. A useful next Blood experiment would run the same SQLite transaction and compare persisted rows, aggregate counts and cursors as well as process memory and time.
