# Pigment browser build benchmark

Run from the repository root on Apple Silicon macOS with recent Node (tested on 26),
Google Chrome and Playwright at `~/.local/lib/node_modules/playwright`. Install
the locked dependencies in `benchmarks/` and `examples/demo/` with `npm ci`
in each directory. The runner checks React and React DOM 19.3.1 and scheduler
0.28.0 through normal demo resolution. The product needs none of the benchmark tools.

```sh
node realbench/run.mjs --smoke   # competitors only (dev + prod), two builds each, no timing report
node realbench/run.mjs           # requires the current native release at ./build/flow
```

The full run writes `realbench/results.json` after verification. It includes
environment details, the Flow binary hash, ordered raw milliseconds and output
hashes, median and nearest-rank p95 (the maximum of 12), and uncompressed and
default gzip JS bytes for both development (`summary`, `runs`) and production
`--minify` (`summaryMinify`, `runsMinify`) builds, plus incremental `flow dev`
rebuild timings (`incrementalDev`). Two warmup rounds precede 12 measured rounds.
Each round rotates the starting tool by one. Each build starts a fresh process
with an absent output directory. Wall time covers spawn through exit, including
Node startup and API imports for Rolldown and Rspack. Flow and esbuild use
native executables. No persistent build cache is used. OS filesystem caches
stay warm.

All build `examples/demo/main.tsx` for browsers with automatic JSX, external
SVG URLs and CSS, without source maps:

- **Development (`summary`)**: `NODE_ENV="development"`, no minification; asserts
  `bundle.js` contains `react-dom-client.development.js` (matches v0.2).
- **Production (`summaryMinify`)**: `NODE_ENV="production"` with minification
  (`flow --minify`, `esbuild --minify`, `rolldown` `minify: true`, `rspack`
  `mode: 'production'`, `optimization.minimize: true`); asserts `bundle.js`
  does not contain `react-dom-client.development.js`.

Rolldown 1.6 removed CSS bundling, so its built-in copy loader emits the demo's
single self-contained stylesheet. Flow also generates HTML during its build.
For the others the checker supplies a minimal page outside timing. Sizes exclude
HTML, CSS and SVG.

For incremental dev measurement (full run only), the runner copies
`examples/demo` into a temporary directory under `realbench/` (never mutating
`examples/demo`), symlinks `examples/demo/node_modules` if present, starts
`./build/flow dev <tmpEntry> --port 0 --outdir <tmpOut>` with `PATH=""`,
connects to `GET /__flow/events`, and measures 5 warm TSX edits (`cssOnly: false`)
and 3 warm CSS edits (`cssOnly: true`), recording both server `rebuildMs` and
end-to-end SSE delivery latency (median and p95, reporting the `< 15ms` p95
target) before shutting down cleanly.

The runner hashes all emitted paths and bytes after each build, including
warmups. After all builds it serves each distinct output (dev and prod) from
memory in an isolated Chrome page via Playwright request interception. It checks
styles, logo decoding, palette navigation, editing, reset, copy actions (with an
in-memory clipboard) and SVG download. Browser errors or inconsistent hashes fail
the run. No browser startup, verification, hashing, compression or cleanup is
timed.

## RealBench OSS

Use this separate benchmark for TodoMVC, SVGOMG, TakeNote, p5, Monkeytype,
Excalidraw, Memos and Actual. Current Flow builds also check
[Monaco Editor](oss/README.md#monaco-editor). Use Node.js 26, Chrome and Blood 0.0.26.
Start with [one correctness pass on the current binary](oss/README.md#check-a-change).
See the [v0.7.0 comparison](oss/results/README.md) for the tested entries and limits.
Only historical comparisons need both release commits. Run the following
commands from the repository root in the same shell for that comparison.

### Build the two release binaries

Extract only Blood sources into a new temporary directory. This keeps the
checkout, `build/flow` and the Pigment results unchanged.

```sh
work=$(mktemp -d)
compiler="$PWD/.tools/blood/bin/blood"
"$compiler" --version
mkdir "$work/v05" "$work/v06"
git archive 409fa2e33412ea3f76d4f7ddb06e7cda74b087fc -- '*.blood' | tar -xf - -C "$work/v05"
git archive 4bf79933078ad354f906b9e79bcfc887051c3bda -- '*.blood' | tar -xf - -C "$work/v06"
(cd "$work/v05" && "$compiler" build main --release -o "$work/vein05")
(cd "$work/v06" && "$compiler" build main --release -o "$work/vein06")
env -i PATH= "$work/vein05" --version
env -i PATH= "$work/vein06" --version
shasum -a 256 "$work/vein05" "$work/vein06"
```

Check for `vein 0.5.0` and `vein 0.6.0`, in that order. Keep both files for
all runs. Record the hashes for your run. Builds in different directories
can have different binary hashes.

Continue with the [historical commands](oss/README.md#reproduce-historical-results) in the same shell.

### Isolate the apps

Use a dedicated cache outside this checkout. No parent directory of the
cache can contain `node_modules`. Run the benchmark from outside the
checkout with `NODE_PATH` and `NODE_OPTIONS` unset. Otherwise a dependency
of Flow, such as React, can hide a missing dependency in the app. Do not
link the app to a shared install.

The dev runner checks the links in each temporary copy. It does not edit
the prepared app. For Actual only, Chrome uses the upstream test user
agent `playwright`. This selects the local SQLite path and avoids news
requests. The dev server does not get a routing workaround.

### Read the warm dev results

Each app and tool uses a disposable copy and a local dev server. First, the
app must pass its browser checks. Each edit then starts in a fresh Chrome
context on the same running server. The clock starts before the file write.
It stops when Chrome finds the expected text in a visible element. This
includes browser observation latency. It does not measure the time to a
screen paint. A server notification is not proof of a visible change.

For each supported leaf, shared or entry edit, the default check makes one
change without a timer. With `--trials 2`, the current comparison excludes
two warmups and reports two samples. Their mean is the median. The larger
sample is not a reliable estimate of p95.

The historical run with `--trials 20` excludes two
warmups and reports 20 samples. It restores the file outside the timed
step. The median uses the two middle values. The p95 is the 19th value in
ascending order. A document reload and a loss of app state are separate
observations. Without an app state probe, state is `unmeasured`.

The recovery check adds a syntax error to a working script, restores the
original bytes and makes a valid edit. It requires evidence of the error
and a visible update on the same server. A manual reload is not automatic
recovery. Missing diagnostics are not a pass.

Do not compare adapted entries with raw entries, or page-only builds with
full app builds. Unsupported or failed cases have no score.
