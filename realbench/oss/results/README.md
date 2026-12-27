# RealBench OSS: Vein 0.5 and 0.6

**Neither release passed a complete app on its original entry.** Vein 0.6
passed TodoMVC after a byte-identical copy of `index.js` became `index.jsx`.
Vein 0.5 then stopped at a nonliteral React Router import. Both releases
passed only the page portion of SVGOMG. There is no complete workload for
a speed comparison between the releases, or enough evidence for an overall
tool ranking.

## What ran in Chrome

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

## TodoMVC with the .jsx entry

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

## Live edits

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

## Priorities for v0.7

1. Accept JSX in `.js` with an explicit loader. Test export arrays and
   package imports on p5 and Actual. Add runtime enum support for TakeNote.
   Test each next blocker before claiming that an app works.
2. Handle bounded dynamic imports and worker URLs. Define how apps supply
   virtual modules, styles and non-React JSX. Keep unsupported cases explicit.
3. Reduce the TodoMVC JS size gap. Measure retained modules before changing
   tree shaking or minification. Recheck Chrome after each change.
4. Preserve the draft across component edits. Use the three edit probes to
   distinguish state retention from a fast reload.

## Evidence and rerun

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
not a cold system cache. See the [method](../README.md#read-the-report)
for resource and size definitions.
