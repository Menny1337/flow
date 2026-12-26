# Vein

Vein v0.4 is a standalone native browser bundler written in Blood. It builds and serves JavaScript, TypeScript, JSX and TSX apps from a single entry with **zero Node.js required at runtime**.

Vein is local-only: the CLI runs locally against files on disk, and the built-in dev server binds exclusively to `127.0.0.1`.

## Try it

Use Blood 0.0.23 to compile Vein. Skip `./scripts/setup-blood.sh` if `blood` is already on your `PATH`. Node.js 26 with npm is only needed for the convenience scripts, demo dependencies (`react`, `react-dom`), tests, and benchmarks — not for running `build/vein`.

```sh
./scripts/setup-blood.sh
npm ci
npm run dev
```

Open [127.0.0.1:5173](http://127.0.0.1:5173) to try **Pigment**, the React demo in `examples/demo`. Browse six palettes, edit swatches to recolor the landscape, copy hex values or CSS variables, and download the SVG. Edits last until page reload and all assets are local.

- `npm run build` compiles the native CLI to `build/vein`. It checks `.tools/blood/bin/blood` first, then `PATH`.
- `npm run demo` builds the demo into `dist/`. Append `-- --minify` for production JavaScript.
- `npm run dev -- --port 8080 --outdir build/preview` overrides the dev server port and output directory.
- `npm test` rebuilds `build/vein` and runs `tests/*.test.mjs` and `verification/*.test.mjs`. Run `.tools/blood/bin/blood test` separately for Blood unit tests.

## Bundle and serve your app

Run the compiled native binary directly with no Node.js runtime dependency:

```sh
./build/vein build examples/demo/main.tsx [--outdir DIR] [--minify] [--sourcemap] [--html FILE] [--hash] [--define KEY=VALUE]
./build/vein dev examples/demo/main.tsx [--port PORT] [--outdir DIR] [--sourcemap] [--html FILE] [--define KEY=VALUE]
```

Use `--port 0` with `dev` to bind an ephemeral local port. The default output directory is `dist/` and the default dev port is `5173`. Check the installed version with `./build/vein --version` (`vein 0.4.0`).

From another project, you can invoke the launcher with the actual path to your checkout (it resolves entry and output paths relative to your current directory):

```sh
/path/to/vein/bin/vein build src/main.tsx --minify
/path/to/vein/bin/vein dev src/main.tsx --port 8080
```

Serve the entire output directory together. By default, Vein generates `index.html` with a `#root` mount and deferred `bundle.js`, plus `bundle.css` and `assets/` when needed.

### Flags

- `--outdir DIR` — output directory (default: `dist/`).
- `--minify` — sets `process.env.NODE_ENV` to `"production"`, runs graph-wide ESM tree shaking for `"sideEffects": false` packages, and minifies linked JavaScript with safe local-identifier mangling (preserving object property names, shorthand `{ x }`, globals, and `eval` scopes).
- `--define KEY=VALUE` — compile-time constant replacement (repeatable, available in both `build` and `dev`), e.g. `--define __VERSION__='"0.4.0"' --define FEATURE_X=true --define process.env.NODE_ENV='"production"'`. Leaves string literals, comments, object keys, member-expression RHS identifiers, and local declarations untouched. Invalid forms fail with a non-zero exit.
- `--sourcemap` — emits a column-granular Source Map v3 file (`bundle.js.map`, or `bundle.<8-hex>.js.map` with `--hash`) containing `sources`, `sourcesContent`, `names` (preserving original names for mangled local identifiers), and 4-/5-field VLQ `mappings`, and appends `//# sourceMappingURL=...`. Omitted by default (no `.map` file emitted).
- `--html FILE` — injects `<link rel="stylesheet" href="./bundle.css">` (only when CSS is emitted) and `<script defer src="./bundle.js"></script>` (or hashed filenames with `--hash`) into your HTML template while preserving custom markup, `<title>`, and `<meta>` tags. Falls back to the built-in `#root` template when omitted.
- `--hash` — emits content-hashed BLAKE3 8-hex filenames (`bundle.<8-hex>.js`, `chunk-<name>.<8-hex>.js` for dynamic chunks, `bundle.<8-hex>.css` when CSS is present, and `bundle.<8-hex>.js.map` with `--sourcemap`) plus `manifest.json` mapping logical names (`"bundle.js"`, `"chunk-*.js"`, `"bundle.css"`, `"bundle.js.map"`) to emitted filenames. Rebuilds remove stale hashed bundle/chunk artifacts in `--outdir` while preserving unrelated user files. Omitted by default (unhashed names, no `manifest.json`).
- `--port PORT` (`dev` only) — local loopback port on `127.0.0.1` (default: `5173`, `0` for ephemeral).

ES modules, CommonJS, JSX (automatic React runtime) and TSX are supported. Use literal paths for `require()` and `import()`. Static-only graphs emit a single `bundle.js` with no chunk loader overhead; dynamic `import()` splits async boundaries into `chunk-<name>.js` files and deduplicates shared dependencies across async chunks into a single shared chunk so singleton state is preserved. Import plain CSS for side effects, JSON for data, and images or fonts for their emitted URLs. Local CSS `@import` rules are inlined and relative `url()` references are rewritten.

Package and path resolution supports `tsconfig.json` `compilerOptions.paths` (e.g. `@/*`) and `baseUrl` (including JSONC comments, falling back to `node_modules` for unmatched bare specifiers), `package.json` wildcard subpath `exports` (including conditional wildcards, longest-prefix precedence, and rejecting `..` traversal and unexported subpaths), and `"sideEffects"` glob arrays (e.g. `["*.css", "./src/polyfill.js"]`) during `--minify` tree shaking.

By default, `process.env.NODE_ENV` is replaced with `"development"`. Constant branches (`if (false)`, `process.env.NODE_ENV` comparisons, constant ternaries) are folded and dead `require()` calls inside eliminated branches are not bundled or required to exist. TypeScript is transpiled without type checking.

## Architecture

Vein v0.4 runs everything inside the single `build/vein` Blood binary (no external JS workers or child processes):

- **CLI & Low-Latency OS-Event Dev Server** — parses `build` and `dev` commands (including `--define`), serves build output on `127.0.0.1:<port>`, watches project files with low-latency OS file events (supporting in-place edits and atomic temp-file renames), skips re-transforming unchanged dependencies (such as `node_modules`) on incremental rebuilds, exposes `GET /__vein` returning `{ version, error, cssOnly, rebuildMs }`, and streams live updates over SSE at `GET /__vein/events` (enforcing loopback `Host` and `GET`/`HEAD` checks). The injected HTML client uses `EventSource('/__vein/events')` with a polling fallback, hot-swaps `<link rel="stylesheet">` in place on CSS-only edits (leaving `bundle.js` untouched and preserving React/DOM state), and renders a 500 reload page if the initial build fails.
- **JS/TS/JSX Lexer & Transform** — tokenizes JavaScript, TypeScript, JSX, and TSX natively, strips types, lowers JSX to the automatic React runtime, applies `--define` constant substitution safely across AST/token contexts, handles ESM/CJS semantics (including live bindings and `export default` value snapshots vs `export { x as default }` live aliases), folds constant branches, and extracts static and dynamic dependencies.
- **Resolver & Module Graph** — resolves relative, directory, `tsconfig.json` (`paths` + `baseUrl`, JSONC-aware), and `node_modules` package imports (common entry fields, explicit and wildcard subpath `exports` with conditional exports and longest-prefix precedence, and `"sideEffects"` boolean or glob-array metadata), and builds the dependency graph.
- **Scope-Hoisting Linker, Chunk Splitter, Tree Shaker & Minifier** — flattens pure acyclic ESM modules into a single lexical scope (no per-module `function(module, exports, require)` wrapper) while automatically falling back to wrappers for cycles and CommonJS; emits single-file `bundle.js` for static-only graphs or splits dynamic `import()` boundaries into `chunk-<name>.js` with shared-chunk deduplication; drops unused exports and unreachable modules matching `"sideEffects"` rules in `--minify`; and performs safe local-identifier mangling while respecting properties, shorthand objects, globals, and `eval`.
- **Column-Granular Source Maps, CSS & Asset Pipeline** — emits Source Map v3 JSON with 4- and 5-field VLQ mappings, accurate original `(line, col)` positions, and `names` entries for mangled local identifiers across both hoisted and wrapped/minified bundles; inlines local CSS `@import` rules; rewrites relative `url()` references; copies referenced assets into `assets/`; injects assets into built-in or `--html` templates; and supports BLAKE3 `--hash` naming with `manifest.json` and stale artifact cleanup (including hashed chunks).

## Benchmarks

Benchmark tooling and pinned competitor packages (`@rspack/core`, `rolldown`, `esbuild`) live in `benchmarks/` and are not required by Vein itself. Install them with `npm ci` inside `benchmarks/` before running:

```sh
node benchmarks/run.mjs --smoke   # synthetic scaling ladder, competitors only (default + minify)
node benchmarks/run.mjs           # full run against v0.4 ./build/vein -> benchmarks/results/
node realbench/run.mjs --smoke    # Pigment React app, competitors only (dev + prod)
node realbench/run.mjs            # full run against v0.4 ./build/vein -> realbench/results.json
```

The synthetic benchmark scales across `js-10`, `js-100`, `js-1000`, `js-10000`, and `ts-1000`, comparing standalone `vein` and `esbuild-cli` binaries against Node API adapters for `esbuild`, `rolldown`, and `@rspack/core` with checksum and module-count verification outside timing and JS + gzip (level 9) byte reporting. Existing graphs (`js-10`, `js-100`, `js-1000`, `ts-1000`) run 1 warmup + 20 default / 10 `--minify` rotated rounds for direct v0.3→v0.4 deltas; the 10,000-module `js-10000` row runs 1 warmup + 5 default / 3 `--minify` rotated rounds.

The Pigment benchmark builds `examples/demo/main.tsx` (2 warmups + 12 rotated rounds) in both development and production `--minify` modes, verifies deterministic output hashes and interactive rendering in Chrome via Playwright outside timing, and measures warm incremental `vein dev` rebuilds (5 TSX edits + 3 CSS hot-swap edits via SSE, reporting median and p95 latency) against a temporary copy of `examples/demo`.

### Benchmarks (v0.3 → v0.4)

Measured on Apple M6 (arm64, macOS Darwin 27.3.0), Node v26.15.0, Chrome `159.0.8154.113`, blood `0.0.23`. Vein v0.4 release binary: `build/vein` (`1.5M`, SHA-256 `233a9243a8fdef1767c5d912beb94802ea5f8200aab7aa48d9be31f7737bf187`; v0.3 baseline: `47f55d71be0f465c0337394ca843efa6ae576181419f035a593cf205c973448f`). See [`benchmarks/results/report.md`](benchmarks/results/report.md) and [`realbench/results.json`](realbench/results.json) for all competitor rows and raw samples.

| Suite | Mode | v0.3 (median ms / JS B / gz B) | v0.4 (median ms / JS B / gz B) | `esbuild` / `esbuild-cli` | `rolldown` |
| --- | --- | --- | --- | --- | --- |
| `js-10` | default | 2.041 ms / 2566 / 376 | **2.042 ms** / 2566 / 376 | 4.210 ms / 2797 / 395 | 30.336 ms / 2637 / 394 |
| `js-100` | default | 4.028 ms / 26260 / 1848 | **4.104 ms** / 26260 / 1848 | 5.930 ms / 28743 / 2166 | 31.758 ms / 27141 / 2115 |
| `js-1000` | default | 32.404 ms / 269374 / 17369 | **25.466 ms** / 269374 / 17369 | 19.411 ms / 295258 / 20634 | 41.156 ms / 279254 / 20053 |
| `js-10000` | default | — (new in v0.4) | **239.668 ms** / 2763388 / 176198 | 156.720 ms / 3032255 / 208419 | 134.162 ms / 2872249 / 203881 |
| `ts-1000` | default | 34.919 ms / 269374 / 17369 | **28.422 ms** / 269374 / 17369 | 19.370 ms / 295258 / 20633 | 41.057 ms / 279254 / 20053 |
| `js-10` | `--minify` | — | **2.218 ms** / 1523 / 293 | 4.501 ms / 1518 / 287 | 30.370 ms / 1467 / 244 |
| `js-100` | `--minify` | — | **5.080 ms** / 15330 / 1651 | 6.371 ms / 15421 / 1635 | 33.392 ms / 14804 / 1201 |
| `js-1000` | `--minify` | 36.910 ms / 172749 / 15729 | **33.504 ms** / **155746** / 15544 | 20.973 ms / 156737 / 15366 | 45.176 ms / 150720 / 10537 |
| `js-10000` | `--minify` | — (new in v0.4) | **331.370 ms** / **1610732** / 160799 | 172.337 ms / 1620725 / 158096 | 177.584 ms / 1540702 / 109022 |
| `ts-1000` | `--minify` | 40.374 ms / 172749 / 15729 | **36.027 ms** / **155746** / 15544 | 21.020 ms / 156737 / 15375 | 45.092 ms / 150720 / 10537 |
| Pigment (React 19.3.1) | dev | 18.305 ms / 1290661 / 224420 | **21.007 ms** / 1290661 / 224420 | 22.333 ms / 1253254 / 212956 | 46.743 ms / 1007440 / 197469 |
| Pigment (React 19.3.1) | `--minify` | 22.169 ms / 305183 / 86013 | **30.994 ms** / **238262** / **75268** | 17.573 ms / 230019 / 72348 | 51.071 ms / 227591 / 70855 |

Incremental `vein dev` on Pigment (React 19.3.1, SSE via native macOS OS events):

- **TSX (warm, 5 edits):** rebuild median **2.85 ms** (p95 2.90 ms), SSE median **6.20 ms** / **p95 8.51 ms** (v0.3 p95: 105.6 ms, **-91.9%**)
- **CSS (hot-swap, 3 edits):** rebuild median **1.01 ms** (p95 1.05 ms), SSE median **5.19 ms** / **p95 6.93 ms** (v0.3 p95: 103.7 ms, **-93.3%**)

## Scope and limits

Vein is local-only and intentionally narrower than full-featured bundlers like Rspack. There is no JavaScript HMR (CSS edits hot-swap in place; JS/TS edits trigger a full page reload), CSS Modules, or Rspack loader/plugin compatibility. External CSS imports are hoisted and lose enclosing local import conditions. TypeScript is not type-checked. The dev server serves incremental single-bundle builds with `--define` support; dynamic `import()` chunk splitting is currently a `vein build` feature. macOS dev watching uses `std.sys.pal_watch_darwin_*` (FSEvents) with a lightweight 5 ms stat check over tracked files (`<= 256` files) while SSE clients are connected, avoiding any C `ffi` dependency while keeping SSE p95 under 15 ms.
