# Pigment browser build benchmark

Run from the repository root on Apple Silicon macOS with recent Node (tested on 26),
Google Chrome and Playwright at `~/.local/lib/node_modules/playwright`. Install
the locked dependencies in `benchmarks/` and `examples/demo/` with `npm ci`
in each directory. The runner checks React and React DOM 19.3.1 and scheduler
0.28.0 through normal demo resolution. The product needs none of the benchmark tools.

```sh
node realbench/run.mjs --smoke   # competitors only (dev + prod), two builds each, no timing report
node realbench/run.mjs           # requires native v0.5 release at ./build/vein
```

The full run writes `realbench/results.json` after verification. It includes
environment details, the Vein binary hash, ordered raw milliseconds and output
hashes, median and nearest-rank p95 (the maximum of 12), and uncompressed and
default gzip JS bytes for both development (`summary`, `runs`) and production
`--minify` (`summaryMinify`, `runsMinify`) builds, plus incremental `vein dev`
rebuild timings (`incrementalDev`). Two warmup rounds precede 12 measured rounds.
Each round rotates the starting tool by one. Each build starts a fresh process
with an absent output directory. Wall time covers spawn through exit, including
Node startup and API imports for Rolldown and Rspack. Vein and esbuild use
native executables. No persistent build cache is used. OS filesystem caches
stay warm.

All build `examples/demo/main.tsx` for browsers with automatic JSX, external
SVG URLs and CSS, without source maps:

- **Development (`summary`)**: `NODE_ENV="development"`, no minification; asserts
  `bundle.js` contains `react-dom-client.development.js` (matches v0.2).
- **Production (`summaryMinify`)**: `NODE_ENV="production"` with minification
  (`vein --minify`, `esbuild --minify`, `rolldown` `minify: true`, `rspack`
  `mode: 'production'`, `optimization.minimize: true`); asserts `bundle.js`
  does not contain `react-dom-client.development.js`.

Rolldown 1.6 removed CSS bundling, so its built-in copy loader emits the demo's
single self-contained stylesheet. Vein also generates HTML during its build.
For the others the checker supplies a minimal page outside timing. Sizes exclude
HTML, CSS and SVG.

For incremental dev measurement (full run only), the runner copies
`examples/demo` into a temporary directory under `realbench/` (never mutating
`examples/demo`), symlinks `examples/demo/node_modules` if present, starts
`./build/vein dev <tmpEntry> --port 0 --outdir <tmpOut>` with `PATH=""`,
connects to `GET /__vein/events`, and measures 5 warm TSX edits (`cssOnly: false`)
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
