# Vein

Vein v0.5 is a native browser bundler written in Blood. It builds and serves JavaScript, TypeScript, JSX and TSX apps from one entry file. **The native CLI does not need Node.js at runtime.**

Vein is local-only: the CLI runs locally against files on disk, and the built-in dev server binds exclusively to `127.0.0.1`.

## Try it

Use Blood 0.0.23 to compile Vein. Skip `./scripts/setup-blood.sh` if `blood` is already on your `PATH`. Use Node.js 26 with npm for the convenience scripts, demo dependencies (`react`, `react-dom`), tests and benchmarks.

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

Use `--port 0` with `dev` to select a free local port. The default output directory is `dist/` and the default dev port is `5173`. Check the installed version with `./build/vein --version` (`vein 0.5.0`).

From another project, you can invoke the launcher with the actual path to your checkout (it resolves entry and output paths relative to your current directory):

```sh
/path/to/vein/bin/vein build src/main.tsx --minify
/path/to/vein/bin/vein dev src/main.tsx --port 8080
```

Serve the entire output directory together. By default, Vein generates `index.html` with a `#root` mount and deferred `bundle.js`, plus `bundle.css` and `assets/` when needed.

### Flags

- `--outdir DIR`: Write files to this directory (default: `dist/`).
- `--minify` (`build` only): Set `process.env.NODE_ENV` to `"production"`, remove unused ESM code and shorten local names. Keep object keys, shorthand properties, globals and names visible to `eval`.
- `--define KEY=VALUE`: Replace global constants in `build` and `dev`. Repeat the flag for each value, for example `--define __VERSION__='"0.5.0"' --define FEATURE_X=true`. Vein skips string literals, comments, object keys, property names and local declarations. Invalid definitions cause a nonzero exit.
- `--sourcemap`: Write a Source Map v3 file next to each JavaScript file, for example `bundle.js.map` and `chunk-lazy.js.map`. Each script has a `sourceMappingURL` comment. Maps contain `sources`, `sourcesContent`, `names` and column mappings. Minified maps include original names for renamed local identifiers.
- `--html FILE`: Add a deferred bundle script and, if available, the stylesheet link to your HTML template. Vein keeps custom markup, titles and metadata. Without this option, Vein uses its `#root` template.
- `--hash` (`build` only): Add eight hexadecimal BLAKE3 digits to bundle and chunk filenames. `manifest.json` lists the output names for scripts, styles and maps. Rebuilds remove stale hashed bundles and chunks.
- `--port PORT` (`dev` only): Listen on `127.0.0.1` (default: `5173`, `0` for a free port).

### Dynamic imports in build and dev

Use a string literal for `import()` and `require()`. Both commands use the same chunk planner and loader. For example, `const panel = await import('./panel.ts')` loads `chunk-panel.js` on demand if no static import includes the panel. The entry keeps its static dependencies. Lazy modules that use the same dependency share one instance. A static-only app has one `bundle.js` and no chunk loader.

The dev server caches transformed scripts, dependencies and source mappings. It checks chunk membership again after script edits. It replaces changed chunks and removes obsolete chunks and maps that it wrote during the session. If an import is missing, fix the path or create the file in the watched directory. The next successful build reloads the page.

Vein supports ES modules, CommonJS, JSX (automatic React runtime) and TSX. Import plain CSS for side effects, JSON for data, and images or fonts for their output URLs. CSS from lazy modules goes into `bundle.css`. Vein inlines local CSS `@import` rules and updates relative `url()` references.

Package and path resolution supports `tsconfig.json` `compilerOptions.paths` (e.g. `@/*`) and `baseUrl` (including JSONC comments, falling back to `node_modules` for unmatched bare specifiers), `package.json` wildcard subpath `exports` (including conditional wildcards, longest-prefix precedence, and rejecting `..` traversal and unexported subpaths), and `"sideEffects"` glob arrays (e.g. `["*.css", "./src/polyfill.js"]`) during `--minify` tree shaking.

By default, `process.env.NODE_ENV` is replaced with `"development"`. Constant branches (`if (false)`, `process.env.NODE_ENV` comparisons, constant ternaries) are folded and dead `require()` calls inside eliminated branches are not bundled or required to exist. TypeScript is transpiled without type checking.

## Architecture

The `build/vein` binary runs the compiler and server without external JavaScript workers or child processes. The build command uses native tasks for parallel script reads and scope analysis on large graphs. The linker keeps module evaluation order. It combines eligible acyclic ESM modules in one scope and uses wrappers for cycles, CommonJS and split bundles. It preserves live bindings and distinguishes `export default x` (a value snapshot) from `export { x as default }` (a live alias).

The server accepts `GET` and `HEAD` with a loopback `Host`. `GET /__vein` returns `{ version, error, cssOnly, rebuildMs }`. The HTML client uses server-sent events (SSE) at `/__vein/events` and falls back to polling. An initial build error returns HTTP 500 with a reload client. CSS-only edits replace the stylesheet link without rewriting JavaScript or resetting page state.

## Benchmarks

Benchmark tooling and pinned competitor packages (`@rspack/core`, `rolldown`, `esbuild`) live in `benchmarks/` and are not required by Vein itself. Install them with `npm ci` inside `benchmarks/` before running:

```sh
node benchmarks/run.mjs --smoke   # synthetic scaling ladder, competitors only (default + minify)
node benchmarks/run.mjs           # full run against v0.5 ./build/vein -> benchmarks/results/
node realbench/run.mjs --smoke    # Pigment React app, competitors only (dev + prod)
node realbench/run.mjs            # full run against v0.5 ./build/vein -> realbench/results.json
```

The synthetic benchmark compares the native `vein` and `esbuild-cli` binaries with Node API adapters for `esbuild`, `rolldown` and `@rspack/core`. It checks the checksum and module count outside the timed step. It reports raw JavaScript bytes and gzip bytes at level 9. `js-10`, `js-100`, `js-1000` and `ts-1000` use one warmup, 20 default rounds and 10 minified rounds. `js-10000` uses one warmup, five default rounds and three minified rounds. The tool order rotates each round.

The Pigment benchmark builds `examples/demo/main.tsx` (2 warmups + 12 rotated rounds) in both development and production `--minify` modes, verifies deterministic output hashes and interactive rendering in Chrome via Playwright outside timing, and measures warm incremental `vein dev` rebuilds (5 TSX edits + 3 CSS hot-swap edits via SSE, reporting median and p95 latency) against a temporary copy of `examples/demo`.

### Results for v0.4 and v0.5

Both full runs used the same fixtures and trial counts on an Apple M6 (arm64, Darwin 27.3.0) with Node 26.15.0, Chrome 159.0.8154.113 and Blood 0.0.23. Run the commands above to generate the full reports, including results for the other tools.

| App | Mode | v0.4 median (ms) | v0.5 median (ms) | JS bytes (v0.4 / v0.5) | Gzip bytes (v0.4 / v0.5) |
| --- | --- | ---: | ---: | ---: | ---: |
| `js-10` | default | 2.042 | 2.152 | 2566 / 2566 | 376 / 376 |
| `js-100` | default | 4.104 | 3.536 | 26260 / 26260 | 1848 / 1848 |
| `js-1000` | default | 25.466 | 13.272 | 269374 / 269374 | 17369 / 17369 |
| `js-10000` | default | 239.668 | 125.357 | 2763388 / 2763388 | 176198 / 176198 |
| `ts-1000` | default | 28.422 | 13.264 | 269374 / 269374 | 17369 / 17369 |
| Pigment | default | 21.007 | 16.193 | 1290661 / 1290661 | 224420 / 224420 |
| `js-10` | `--minify` | 2.218 | 2.274 | 1523 / 1416 | 293 / 262 |
| `js-100` | `--minify` | 5.080 | 4.223 | 15330 / 14089 | 1651 / 1247 |
| `js-1000` | `--minify` | 33.504 | 19.247 | 155746 / 142805 | 15544 / 11038 |
| `js-10000` | `--minify` | 331.370 | 192.177 | 1610732 / 1464299 | 160799 / 112210 |
| `ts-1000` | `--minify` | 36.027 | 19.728 | 155746 / 142805 | 15544 / 11038 |
| Pigment | `--minify` | 30.994 | 24.601 | 238262 / 234054 | 75268 / 75035 |

Both default 1,000-module builds took less than 14 ms. The default 10-module build took 0.11 ms more than in v0.4. With `--minify`, gzip size decreased by 29.0% for `js-1000` and 0.3% for Pigment. The Pigment production build took 20.6% less time but did not meet the 21 ms target.

For Pigment, the v0.5 dev server sent SSE notifications in 9.79 ms at p95 for five warm TSX edits and 7.52 ms at p95 for three CSS edits. A separate test added a dynamic import to the demo and changed the lazy module 101 times per mode. The p95 time from write to notification was 11.72 ms without source maps and 13.42 ms with source maps.

## Scope and limits

JavaScript and TypeScript edits reload the page, including edits to lazy chunks. Vein does not support JavaScript HMR, CSS Modules or Rspack loaders and plugins. External CSS imports lose conditions from enclosing local imports. Vein does not check TypeScript types.

The dev server watches the entry directory and its subdirectories. It skips the output directory, `node_modules`, `build` and tool directories. On macOS it uses FSEvents. With an SSE client and up to 256 tracked files, it also checks file metadata every 5 ms. The SSE p95 target is below 15 ms, not a guarantee.
