# RealBench OSS: Vein 0.7.0

These measurements predate the rename to Flow. The reproduction commands below use the original Vein tools and flags. For the current CLI, see the [Flow instructions](../README.md#check-a-change).

**Vein passed all eight configured apps in Chrome** in development builds,
production builds and on the dev server. All nine edit probes passed.
The six apps with script edits recovered automatically after a syntax error.
These are [original browser entries with setup steps](../README.md#current-app-inputs),
not full upstream deployments.

Vein had the lowest observed median for six development builds and three
production builds. It emitted more production JS after gzip than every
comparable peer on each app. **Two trials show the results of this run,
not a stable speed ranking.** The set of qualifying tools differs by app.

## Fresh builds

Each cell shows the median of two measured process times in milliseconds.
The first invocation and two warmups are separate. Bold marks the lowest
median in each row. `C` means the build failed, `R` means the Chrome check
failed, and `U` means the work was unequal. These cells have no rank.

| App | Mode | Vein | esbuild | Rolldown | Rspack | Vite | Bun |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| TodoMVC | Dev | **9.19** | 26.04 | 57.19 | 54.46 | 111.64 | 17.17 |
| TodoMVC | Prod | 14.97 | 20.96 | 64.35 | 102.55 | 110.75 | **14.03** |
| SVGOMG | Dev | **22.11** | 64.84 | 65.95 | 64.35 | 125.32 | 24.37 |
| SVGOMG | Prod | 36.16 | 66.48 | 81.77 | 140.84 | 137.00 | **24.59** |
| TakeNote | Dev | **62.08** | 169.35 | 174.77 | 162.94 | 274.02 | 115.27 |
| TakeNote | Prod | **70.90** | 162.12 | 241.07 | 383.52 | 287.14 | 114.23 |
| p5 | Dev | **1353.24** | R | R | 3048.55 | R | R |
| p5 | Prod | **1417.55** | R | R | 3825.22 | C | R |
| Monkeytype | Dev | **145.86** | R | 697.00 | 695.49 | 951.30 | 537.06 |
| Monkeytype | Prod | **220.94** | R | 748.22 | 979.09 | 911.50 | 475.36 |
| Excalidraw | Dev | **285.94** | 359.91 | R | U | 561.56 | R |
| Excalidraw | Prod | 385.39 | **355.00** | R | U | 574.34 | R |
| Memos | Dev | 340.42 | 370.64 | R | **174.03** | 450.36 | R |
| Memos | Prod | 535.49 | **361.25** | R | 629.45 | 486.19 | R |
| Actual | Dev | 326.31 | R | R | 237.60 | 622.23 | **148.45** |
| Actual | Prod | 435.05 | R | R | 888.22 | 627.67 | **147.25** |

Of 96 rows, 74 passed the browser check and 72 qualified for comparison.
Vein used the native CLI. Bun and esbuild used native commands for TodoMVC
and API drivers for the other apps. The remaining tools used API drivers.
Timing includes process and API startup. Vein writes HTML during the build.
The harness adds HTML for the other tools after timing. These numbers do
not measure compiler time alone.

These failures describe the tested configurations, not general tool limits:

- On p5, Lightning CSS rejected a legacy media query in Vite production.
  The other `R` cells reported an undefined `module`, `module_store` or `aPt`.
- On Monkeytype, the esbuild output read `stop` from an undefined value.
  On Actual, the esbuild output read `NA` from an undefined value and
  the Rolldown output had an unexpected `<` token.
- On Excalidraw and Memos, the Rolldown and Bun configurations returned
  404 for `/locales/en.json`. The Rspack adapter passed Excalidraw's
  interaction but did not preserve addressable lazy ESM worker chunks.

The checks do not cover all services. For example, Vein's p5 editor had
no session API, Memos ran as a guest, and Monkeytype logged offline
configuration and authentication errors. No Vein output had an uncaught
page error or a missing required asset in these checks.

## Vein build samples and size

Time cells show trial 1 / trial 2 in ms. Size cells show **all production
JS in gzip bytes**, including workers and chunks, not just the first load.
The reference is the pre-release build `2d513ac`, not version 0.6.

| App | Dev | Prod | Reference | 0.7.0 | Change |
| --- | ---: | ---: | ---: | ---: | ---: |
| TodoMVC | 8.79 / 9.59 | 15.05 / 14.89 | 136,636 | 103,818 | -24.02% |
| SVGOMG | 22.19 / 22.03 | 36.02 / 36.29 | 190,029 | 190,585 | +0.29% |
| TakeNote | 61.96 / 62.21 | 71.38 / 70.42 | 598,816 | 592,428 | -1.07% |
| p5 | 1354.46 / 1352.03 | 1423.41 / 1411.69 | 2,570,125 | 1,899,112 | -26.11% |
| Monkeytype | 146.41 / 145.32 | 219.67 / 222.21 | 1,587,027 | 1,538,747 | -3.04% |
| Excalidraw | 285.60 / 286.28 | 386.45 / 384.32 | 3,027,217 | 3,012,001 | -0.50% |
| Memos | 336.98 / 343.87 | 535.76 / 535.22 | 4,162,916 | 4,143,679 | -0.46% |
| Actual | 335.22 / 317.41 | 434.67 / 435.44 | 3,685,110 | 3,640,928 | -1.20% |

Total JS decreased from 67,136,461 to 61,859,715 bytes before compression
and from 15,957,876 to 15,121,298 bytes after gzip (5.24% less).
The p5 editor accounted for 671,013 of the 836,578 gzip bytes saved.
SVGOMG grew by 556 gzip bytes. Total CSS stayed at 188,662 gzip bytes.
The apps use the same revisions and entry paths as the reference. TakeNote
now uses explicit aliases instead of links. Monkeytype generates a dated
production version at setup. Its hash can change between preparations.
All five invocations for each Vein row in this run had the same hash.

## Live updates

Times are the two measured delays in ms from a file write to visible
text in Chrome, after two warmups. Each pair had the same document and
state outcome. State refers to the app's probe, not all application data.

| App and edit | Vein | Document | State |
| --- | ---: | --- | --- |
| TodoMVC header | 24.24 / 20.58 | Same | Retained |
| TodoMVC shared input | 13.40 / 12.56 | Same | Retained |
| TodoMVC router entry | 114.68 / 120.80 | Reload | Lost |
| TakeNote landing page | 118.44 / 119.36 | Reload | Not measured |
| p5 version label | 38.54 / 39.67 | Same | Retained |
| Monkeytype logo | 44.11 / 45.43 | Same | Retained |
| Excalidraw welcome screen | 47.79 / 46.83 | Same | Retained |
| Excalidraw locale JSON | 289.57 / 282.39 | Reload | Lost |
| Actual welcome screen | 75.84 / 76.61 | Same | Retained |

There are no live speed ranks. Of 48 app and tool pairs, 24 had no
integrated browser update adapter (esbuild, Rolldown and Bun). This is
a harness limit. Of the other 24, 19 passed the initial interaction.
SVGOMG and Memos have no edit probes. The Vite and Rspack adapters build
workers only at startup on SVGOMG, Memos and Actual. Those results do not
measure equivalent worker updates.

Vite kept the TodoMVC draft on header and shared edits, but not the entry
edit. Rspack reloaded on all three. Vite failed to fetch configuration
during Monkeytype recovery and lacked a named export on p5. Rspack reported
HTML parse errors on p5 and Monkeytype, timed out on Excalidraw and blocked
the Memos click with its error overlay.

## Evidence for 0.7.0

[Build samples](v07-builds.json) cover 392 invocations. [Live samples](v07-edits.json)
include 44 measured edits, 44 warmups, recovery and reasons for exclusions.
The files retain versions, pins and outcomes without local paths or raw
logs. The measured source is `4f733c5`. The machine was an Apple M6 with
32 GiB of memory, Node 26.15.0 and Chrome 159.0.8154.113.

Use the setup instructions and benchmark tools from commit `4f733c5`.
Set `VEIN_SASS` to the standalone Dart Sass 1.97.3 executable. Run the
commands separately. A failed row sets exit code 1. Inspect both reports.

```sh
node "$suite/run.mjs" --compare --vein "$vein" --cache "$work/cache" --seed 42 --trials 2 --output "$work/builds.json"
node "$suite/incremental.mjs" --compare --vein "$vein" --cache "$work/cache" --seed 42 --trials 2 --output "$work/edits.json"
```

## Historical results: Vein 0.5 and 0.6

The following run used different inputs and adapters. Do not compare
these times directly with the 0.7.0 results.

**Neither release passed a complete app on its original entry.** Vein 0.6
passed TodoMVC after a byte-identical copy of `index.js` became `index.jsx`.
Vein 0.5 then stopped at a nonliteral React Router import. Both releases
passed only the page portion of SVGOMG. There is no complete workload for
a speed comparison between the releases, or enough evidence for an overall
tool ranking.

### What ran in Chrome

The development and production process results matched. `A` means the
interaction passed with the listed harness or app changes. `P` means it
passed only with separate Gulp files. `C` means the build failed. `R`
means the output failed in Chrome. The last column is the upstream
production build, not a competitor. `N` means it passed its own build
and browser check. No single-entry tool passed without an adaptation.

| App / entry | 0.5 | 0.6 | esbuild | Rolldown | Rspack | Vite | Webpack | Bun | Upstream |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| TodoMVC .js | C | C | A | A | A | A | A | A | N |
| TodoMVC .jsx | C | A | A | A | A | A | A | A | n/a |
| SVGOMG | P | P | P | P | P | P | P | P | N |
| TakeNote | C | C | C | C | C | C | C | A | C |
| p5 editor | C | C | C | C | C | C | C | R | N |
| Monkeytype | C | C | C | C | C | C | C | C | N |
| Excalidraw | C | C | C | C | C | C | C | C | N |
| Memos | C | C | C | C | R | A | A | C | N |
| Actual Budget | C | C | C | C | C | C | C | C | N |

| App | First Vein blocker or limit | What the control established |
| --- | --- | --- |
| TodoMVC | JSX in `.js` caused a regular expression error. The client template omits the site sidebar. | Add, filter and clear tasks. |
| SVGOMG | The page needs workers, CSS and fonts. All tools needed 1,054,611 extra bytes outside timing. | Paste, optimize and inspect SVG. No page-only rank. |
| TakeNote | TypeScript runtime enum. | Legacy upstream Webpack failed with OpenSSL on Node 26. Only Bun passed the adapted notes demo. No speed rank. |
| p5 | Array of conditional export targets in `@babel/runtime`. | CodeMirror typing worked. No session API or sketch preview. Bun output lacked `global`. |
| Monkeytype | React JSX runtime requested for Solid. | Offline typing and reset worked. Auth and configuration errors remained in the console. |
| Excalidraw | `virtual:pwa-register` needs a plugin. | Draw and undo worked despite missing fonts. |
| Memos | Nonliteral `import()` in TanStack query devtools. | Guest calendar navigation used local Connect responses. Rspack output failed when it read `PROD`. |
| Actual Budget | Cannot resolve `#browser-preload`. | The upstream demo changed months with SQLite isolation headers, the test user agent and `--skip-translations`. |

The upstream checks do not prove full service or visual compatibility.
Chrome checked each distinct output and observed the page for three more
seconds after the interaction. Uncaught errors failed the check. The
Monkeytype, Excalidraw and Actual controls produced 3, 23 and 23 distinct
hashes in 23 builds. None of the controls received a rank.

### TodoMVC with the .jsx entry

Fresh process, milliseconds. Each time cell is **first / median / p95**.
Production size is total emitted JavaScript in gzip bytes. Vein writes
HTML during the build. Other tools get the template outside timing.

| Tool | Development | Production | JS gzip |
| --- | ---: | ---: | ---: |
| Bun | 19.10 / 17.05 / 17.94 | 15.82 / 13.85 / 14.07 | 75,336 |
| esbuild | 24.09 / 24.25 / 25.73 | 19.90 / 20.22 / 20.95 | 76,121 |
| Vein 0.6 | 31.35 / 28.89 / 30.02 | 40.90 / 38.12 / 38.77 | 136,667 |
| Rolldown | 56.05 / 53.42 / 54.88 | 62.57 / 60.80 / 64.59 | 73,011 |
| Rspack | 53.72 / 52.74 / 56.75 | 100.88 / 99.69 / 103.06 | 73,596 |
| Vite | 101.43 / 102.62 / 103.43 | 101.19 / 99.73 / 105.35 | 72,334 |
| Webpack | 264.76 / 245.36 / 251.13 | 763.34 / 767.94 / 789.59 | 73,036 |

Vein 0.6 emitted 60,546 more gzip bytes than esbuild. Its production
process peaked at 17,039,360 bytes of reported RSS. This is not the sum
of all child processes. Persistent **no-edit** development rebuild medians
were 0.66 ms for Rspack, 4.45 ms for Webpack and 6.98 ms for esbuild.
Vein has no matching persistent API in this test.

### Live edits

Only TodoMVC passed the live checks. Cells show **median / p95** in ms
from the file write to visible text in Chrome. Each row has 20 measured
edits per kind. The state probe used an unsubmitted draft.

| Entry | Server | Header | Shared input | Router entry | Reloads | Draft kept |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| .js | Rspack | 133.64 / 137.03 | 133.92 / 136.61 | 133.83 / 140.71 | 60 | 0 |
| .js | Webpack | 162.86 / 193.05 | 156.69 / 197.40 | 158.49 / 174.66 | 60 | 0 |
| .jsx | Vein 0.6 | 117.53 / 121.38 | 115.94 / 119.78 | 115.38 / 119.63 | 60 | 0 |
| .jsx | Vite | 92.58 / 148.40 | 139.18 / 147.64 | 247.79 / 250.36 | 20 | 40 |
| .jsx | Rspack | 134.81 / 158.03 | 136.78 / 139.99 | 134.10 / 150.73 | 60 | 0 |
| .jsx | Webpack | 153.98 / 174.56 | 157.23 / 178.85 | 156.96 / 168.80 | 60 | 0 |

Vite used its React plugin and kept the draft on header and shared edits.
The other adapters reloaded. All six rows showed a syntax error and then
displayed a valid edit without manual reload or restart. These results do
not test an explicit Vein hot acceptance handler.

Of 80 live rows, 29 failed and 45 had no adapter or probe. SVGOMG and
Memos had no edit probe. Actual did not get custom dev headers. An Rspack
native abort on Excalidraw interrupted the first attempt. We isolated its
server, repeated the entire live run and recorded the abort as a failure.
Only the complete run supplied samples. Server start times include different
setup work and have no rank.

### Priorities identified in the historical run

1. Accept JSX in `.js` with an explicit loader. Test export arrays and
   package imports on p5 and Actual. Add runtime enum support for TakeNote.
   Test each next blocker before claiming that an app works.
2. Handle bounded dynamic imports and worker URLs. Define how apps supply
   virtual modules, styles and non-React JSX. Keep unsupported cases explicit.
3. Reduce the TodoMVC JS size gap. Measure retained modules before changing
   tree shaking or minification. Recheck Chrome after each change.
4. Preserve the draft across component edits. Use the three edit probes to
   distinguish state retention from a fast reload.

### Historical evidence and rerun

[Build data](builds.json) covers 1,822 invocations in 296 rows.
[Edit data](edits.json) includes all 360 measured edits and 36 warmups.
Both files retain raw measurements, versions, pins and failure categories.
They omit local paths, environment values and raw logs. Browser error
counts are per distinct output. A successful process exit is not a browser
pass. Compare only verified, repeatable peers in the same input and lane.

Apple M6, 32 GiB, Node 26.15.0, Chrome 159.0.8154.113. Follow the
[frozen build steps](../../README.md#build-the-two-release-binaries) and
[isolated setup](../README.md) to define `bench`. Run serially:

```sh
bench run builds --seed 42 --trials 20
bench incremental edits --seed 42 --trials 20
```

Each command returns 1 if any row fails. Read both reports. Two warmups
precede the measured trials. The first process invocation is separate,
not a cold system cache. See the [method](../README.md#read-a-timed-report)
for resource and size definitions.
