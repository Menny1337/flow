# RealBench: open-source apps

Read the [eight-app findings and v0.7 priorities](results/README.md).
The [build samples](results/builds.json) and [live edit samples](results/edits.json)
include failed and unmeasured rows.

Use Node.js 26, Google Chrome and Blood 0.0.23. First follow the
[release build instructions](../README.md#build-the-two-release-binaries).
Keep the same shell and the `work` variable. Start in the repository root.
The compatibility lockfile supplies Playwright. Keep the app cache and the
working directory outside the repository.

```sh
suite="$PWD/realbench/oss"
npm ci --prefix compatibility --ignore-scripts --no-audit --no-fund
npm ci --prefix "$suite/tools" --include=optional --ignore-scripts --no-audit --no-fund
export VEIN_PLAYWRIGHT="$PWD/compatibility/node_modules/playwright/index.mjs"
mkdir -p "$work/home"
cd "$work"
bench() {
  env -i HOME="$work/home" PATH="$PATH" TMPDIR="$TMPDIR" VEIN_PLAYWRIGHT="$VEIN_PLAYWRIGHT" \
    node "$suite/$1.mjs" --cache "$work/cache" --vein05 "$work/vein05" --vein06 "$work/vein06" \
    --output "$work/$2.json" "${@:3}"
}
bench run prepare --prepare
bench run smoke --smoke --apps todomvc --tools vein05,vein06,esbuild,original
bench incremental dev-smoke --smoke --apps todomvc --tools vein05,vein06,vite
bench run builds --seed 42 --trials 20
bench incremental edits --seed 42 --trials 20
```

Run one command at a time. A smoke run is a correctness check, not a speed
comparison. Read failures before you start a full run. Use these revisions:

| Tool | Commit | Default path |
| --- | --- | --- |
| vein05 | `409fa2e33412ea3f76d4f7ddb06e7cda74b087fc` | `build/vein05` |
| vein06 | `4bf79933078ad354f906b9e79bcfc887051c3bda` | `build/vein` |

The runner checks `--version` with an empty `PATH` and records each binary hash.
The version does not prove the source revision. Keep the build records.
Use a dedicated account without credentials. Preparation downloads pinned source
and dependencies. The app owns its install and can reuse it. Do not run two
jobs in the same cache. Do not use a working source tree as the cache.

## Select work

`--help` lists the comma-separated filters. Omit a filter to select all values.

- `--apps todomvc,svgomg,takenote,p5,monkeytype,excalidraw,memos,actual`
- `--tools vein05,vein06,esbuild,rolldown,rspack,vite,webpack,bun,original`
- `--modes development,production`
- `--lanes process,persistent,original`. The original lane requires the
  `original` tool and production mode. It runs the upstream build, not a
  comparable bundler command. It has no speed rank.
- `--cache DIR` sets the cache. The default is `~/.cache/vein-realbench/oss`.
  The runner rejects ancestor `node_modules` directories. Thus an app cannot
  use React or other packages from the Vein checkout by mistake.
  Each app uses `DIR/apps/<id>`. `--prepare` only sets up the selected apps.
  Other runs also call `prepare` before they build.
- `--seed 42` sets the shuffle seed. `--trials 20` sets the measured count.
  The report flags counts below 20. `--smoke` checks two builds without a
  speed comparison. Omit `--smoke` and `--prepare` for a full run.
- `--output FILE.json` writes JSON and a Markdown file with the same base name.
  The defaults are `report`, `smoke` or `prepare` in this directory.

The runner saves after each app. It exits with code 1 after any setup,
compiler or runtime failure. A failed row stops immediately. Other rows
continue. Check the report even if the exit code is zero: unavailable APIs
and missing original commands have a reason and no measurement.

### Live edits

`incremental.mjs` uses the same cache, app and tool filters, seed and release
paths. Set `--output FILE.json`. It runs one dev server at a time. Vein
0.5 and 0.6, Vite, Rspack and Webpack have live adapters. The other tools
do not receive a simulated reload. The original lane is production only.

Read the [edit and recovery method](../README.md#read-the-warm-dev-results).
Check each edit kind and the separate recovery result. A `same` document
does not prove that the app kept its state. A missing probe has no score.
Smoke checks run one edit per available kind without a summary.
TodoMVC changes the header, the input shared by the header and item editor,
and the router entry. Each change adds or changes visible text. The state
probe checks an unsubmitted draft. On the recovery page only, an uncaught
compiler diagnostic that quotes the injected invalid string is expected.
Other uncaught errors still fail the check.
The Rspack dev server runs in a separate Node process. Its startup time
includes this process. A native abort fails the row, not the benchmark.

## Read the report

The process lane starts one process at a time with no output directory.
Each round rotates the seeded order by one position. Wall time includes
process start, imports, writes and exit. The first invocation is separate.
It is not a cold OS cache test. Two warmups precede the measured trials.
The persistent lane runs one tool at a time in seeded order. It retains
the API instance and output directory and times each no-edit `rebuild()`.
Setup time is separate. This is not an edit or HMR test.

JSON includes the command, versions, invocation order, raw samples and
SHA-256 over sorted relative paths, lengths and bytes. Round 0 is the first
invocation. Median and nearest-rank p95 use measured trials only. On macOS
and supported Linux systems the process time includes `/usr/bin/time`.
CPU is user plus system time at the utility's resolution. Peak RSS is the
largest reported resident set, not the sum across processes. `null` means
not measured. Persistent API rows have no process resource measurement.

Verification, compression, hashing and setup are outside the build time.
Disk bytes are the sum of emitted file lengths. JS and CSS sizes are sums
of individual file sizes, with gzip level 9 and Brotli quality 5. Initial
files were requested before the first page load event. Lazy files were
first requested later during verification. Other files are unobserved,
not presumed lazy. This is not a network transfer or module graph analysis.

Each distinct output in a row gets a fresh Chrome context. After each app
interaction check, Chrome observes the page for three more seconds outside
the timer. `interactionPassed` records the interaction only. An uncaught
error during this interval still fails verification. The loopback
server serves a snapshot, not the source tree. The harness blocks service
workers, third-party requests and external WebSockets. It records blocked
origins, local network errors and console errors separately. Offline guest
API errors do not by themselves fail a check. Failed interactions, uncaught
page errors and missing local documents, scripts, stylesheets or WebAssembly
fail verification. For Actual Budget only, the static server sends
`Cross-Origin-Opener-Policy: same-origin` and
`Cross-Origin-Embedder-Policy: require-corp` for SQLite. It serves WebAssembly
as `application/wasm`. Actual uses its upstream test environment: the
`playwright` user agent selects the direct SQLite worker and avoids news
requests. Unmatched extensionless GET and HEAD routes use its index.
TakeNote document requests for `/app` use the app
index. Missing assets do not use this fallback. These rules do not change
any live dev server.

The harness preserves emitted HTML. For `bundle.js` without HTML it uses
the app template or a `#root` shell. It replaces source scripts with one
module script and links `bundle.css` if present. This is an adaptation,
not compiler output. If SVGOMG fails, a non-original build can retry with
missing files from its dedicated `staticDir`. The report separates these
Gulp workers, styles and fonts from the measured output. It keeps the
unassisted result and excludes the page-only check from speed ranks.

Native rows pass without adaptations. Adapted rows pass with the listed
changes. Partial rows build but fail verification. Unsupported rows fail to
build. Setup failures are not measured. Only complete, verified, repeatable
rows with at least one comparable peer can receive a rank. Compare ranks within one app, mode, lane, input
pass and compatibility class. If an app supplies `adaptedEntry`, all selected
non-original tools also run that entry in a separate pass. The raw result stays
in the report.

## Integration

`prepareApp(id, cache)` from `./run.mjs` returns `root`, `project`, absolute
`entry`, optional absolute `html` and `adaptedEntry`, `defines`, `aliases`,
`adaptations`, optional `original` and `staticDir`, `edits` and `verify`.
Omit `cache` to reuse the default. The module also exports `defaultCache`
and `checkCache(cache)`. Keep temporary working copies under the checked
cache, not the repository. `launchChrome()` and
`isolatedPage(browser, url)` from `./browser.mjs` support local dev checks.
For Actual, pass `{ userAgent: 'playwright' }` as the third argument.
Close the page context and browser after use. Run the focused tests with
`node --test realbench/oss/runner.test.mjs`.
