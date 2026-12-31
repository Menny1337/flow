# RealBench: open-source apps

Current Flow builds check nine workloads. The [Vein 0.7.0 comparison](results/README.md)
covers the original eight apps.

## Check a change

Use Node.js 26, Google Chrome and Blood 0.0.26. Start in the repository
root. The default is **one correctness pass with the current Flow binary**.
There are no competitors, warmups, timings, compression tests or ranks.
The build check runs once for each selected mode and entry. The live check
does one edit of each available kind and one recovery check per entry.
If a live app has no edit fixture, the current check still runs the dev
interaction. It records `verified` separately and marks edits unsupported.

```sh
npm run build
suite="$PWD/realbench/oss"
flow="$PWD/build/flow"
npm ci --prefix compatibility --ignore-scripts --no-audit --no-fund
export FLOW_PLAYWRIGHT="$PWD/compatibility/node_modules/playwright/index.mjs"
work=$(mktemp -d)
cd "$work"
unset NODE_PATH NODE_OPTIONS
node "$suite/run.mjs" --flow "$flow" --cache "$work/cache" --apps todomvc --modes development
node "$suite/incremental.mjs" --flow "$flow" --cache "$work/cache" --apps todomvc
```

Run one command at a time. Keep `work` and the cache for the next check.
Rebuild Flow in the repository after changes. Omit `--flow FILE` to use
this checkout's `build/flow`. The report records its path, `--version`
and SHA-256. Its `ref` is `null`, even if its version matches a release.
If the app needs Sass, set `FLOW_SASS` to an absolute executable path.
Only the current Flow build and dev commands receive this setting.
On macOS and Linux, these commands use `PATH=/bin:/usr/bin` when you set
`FLOW_SASS`. The Dart Sass launcher needs `dirname` and `readlink`.
All other Flow commands use an empty `PATH`. None inherit the host `PATH`.

### Monaco Editor

Use the variables from [Check a change](#check-a-change). The first command
installs `monaco-editor@0.52.2` from the npm lockfile without package scripts.
The second command reuses the installation in `cache/current/apps/monaco`.

```sh
node "$suite/run.mjs" --cache "$work/cache" --apps monaco --prepare
node "$suite/run.mjs" --cache "$work/cache" --apps monaco --flow "$flow"
```

Flow builds the ESM editor, its imported styles, the Codicon font and the
editor and JSON workers. The production check also requires source maps for
the script, stylesheet and both workers. Chrome checks the layout and font,
waits for a JSON error, types the missing value and checks that the error
clears. Both workers must run locally and send a reply. There is no CDN or
prebuilt fallback.

Monaco is a current Flow build check only. Live and comparison runs omit it
by default. If you select it explicitly, live and competitor rows report
`unsupported`. Historical runs reject `--apps monaco`.

## Compare current builds and live edits

Use the same `suite`, `work`, `flow` and `FLOW_PLAYWRIGHT` values as above.
Install the locked tools once. Run one command at a time.

```sh
npm ci --prefix "$suite/tools" --include=optional --ignore-scripts --no-audit --no-fund
node "$suite/run.mjs" --compare --flow "$flow" --cache "$work/cache" --apps todomvc
node "$suite/incremental.mjs" --compare --flow "$flow" --cache "$work/cache" --apps todomvc
```

`--compare` selects `flow,esbuild,rolldown,rspack,vite,bun`. Use `--tools`
for a subset, even without Flow. Omit `--apps` for all eight apps. Both
commands use the current cache, original entry, mode-specific settings
and the same browser checks. Builds use fresh processes only. Public files
are staged after the build. There is no fallback to a prebuilt page.

The default is still one check. For two measured samples, add `--trials 2`.
This excludes two warmups and, for builds, a separate first invocation.
Two samples cannot establish a reliable p95. Use `--output FILE.json` or
keep the `compare-` prefix on the default report names.

Only adapters that confirm equivalent work can receive a build rank.
`execution` identifies native commands and API drivers in fresh processes.
Unequal rows retain their measurements and a reason. Live rows have no
speed ranks. `comparisonReason` records unequal work even if a later
check fails or no edit exists. Missing live adapters or edits are
unsupported. A successful interaction without an edit is not a live
update. Check `document`, `state` and `recovery` separately.

### Current app inputs

The checks use the original browser entries. They are not full upstream
deployments. Setup runs outside Flow. The report lists the adaptations
and the command for each build. Do not compare these rows with the
published release samples.

| App | Current check |
| --- | --- |
| TodoMVC | Use `--loader:.js=jsx` on the original `.js` entry. Do not run the `.jsx` copy. |
| SVGOMG | Gulp renders Nunjucks and compiles Sass. Flow bundles both stylesheets, three fonts and three workers. No page-only retry. |
| TakeNote | Use the local demo and the upstream tsconfig. Set aliases for `@` and `@resources`. Map `stream` and `path` to `stream-browserify` and `path-browserify` without symlinks. Use `--spa` for `/app` in dev. |
| p5 | Render the editor template, copy public files and locales, and use the pinned SVGR loader for React icons. Flow handles `?byUrl` and `?byContent`. The preview service is not part of this check. |
| Monkeytype | Build the workspace dependencies. Run the pinned environment and language plugins for each mode. Prepare Sass, Tailwind and fonts with the app's tools. Serve the static files and use `--jsx=solid`. |
| Excalidraw | Use `--condition excalidraw-source`, the local EJS shell, public files and the generated PWA registration client. |
| Memos | Map `@` to `web/src`. Compile the main and editor stylesheets with the pinned Tailwind compiler and scanner. Use the guest API fixtures. |
| Actual | Build only the `loot-core` backend with upstream Vite. Stage its worker, SQLite WASM, database and migrations. Flow builds the web entry and browser workers. Use `--isolate` in dev. |
| [Monaco Editor](#monaco-editor) | Build a local JSON editor with the pinned npm package. Check development and minified production output. |

Excalidraw and Actual use the registration client from each app's own
PWA plugin. The checks do not build or activate a service worker.

## Reproduce historical results

From the repository root, follow the
[release build instructions](../README.md#build-the-two-release-binaries).
Keep the `work` variable from those instructions. The `bench` function
below selects the historical tool set, not the current binary.

```sh
suite="$PWD/realbench/oss"
npm ci --prefix compatibility --ignore-scripts --no-audit --no-fund
npm ci --prefix "$suite/tools" --include=optional --ignore-scripts --no-audit --no-fund
export FLOW_PLAYWRIGHT="$PWD/compatibility/node_modules/playwright/index.mjs"
mkdir -p "$work/home"
cd "$work"
bench() {
  env -i HOME="$work/home" PATH="$PATH" TMPDIR="$TMPDIR" FLOW_PLAYWRIGHT="$FLOW_PLAYWRIGHT" \
    node "$suite/$1.mjs" --historical --cache "$work/cache" --vein05 "$work/vein05" --vein06 "$work/vein06" \
    --output "$work/$2.json" "${@:3}"
}
bench run prepare --prepare
bench run smoke --apps todomvc
bench incremental dev-smoke --apps todomvc
```

Only for a timed reproduction of the published baseline, run these
commands separately. They are not part of the correctness check.

```sh
bench run builds --seed 42 --trials 20
bench incremental edits --seed 42 --trials 20
```

Use these revisions:

| Tool | Commit | Default path |
| --- | --- | --- |
| vein05 | `409fa2e33412ea3f76d4f7ddb06e7cda74b087fc` | `build/vein05` |
| vein06 | `4bf79933078ad354f906b9e79bcfc887051c3bda` | `build/vein06` |

The runner checks `--version` with an empty `PATH` and records each binary hash.
The version does not prove the source revision. Keep the build records.
Use a dedicated account without credentials. Preparation downloads pinned source
and dependencies. The app owns its install and can reuse it. Do not run two
jobs in the same cache. Do not use a working source tree as the cache.

## Select work

`--help` lists the comma-separated filters. Omit `--apps` for all default
workloads in the selected suite.

- `--apps todomvc,svgomg,takenote,p5,monkeytype,excalidraw,memos,actual,monaco`
- Use `--tools flow` (default) or select historical tools, for example
  `--tools vein06,esbuild`. Without `--compare`, non-Flow tools use
  historical inputs. Do not mix current and historical inputs.
  `--historical` selects `vein05,vein06,esbuild,rolldown,rspack,vite,webpack,bun,original`.
- `--modes development,production` selects both build modes (default).
- `--lanes process,persistent,original`. The original lane requires the
  `original` tool and production mode. It runs the upstream build, not a
  comparable bundler command. It has no speed rank. Select `persistent`
  explicitly for an API correctness check.
- `--cache DIR` sets the cache. The default is `~/.cache/flow-realbench/oss`.
  The runner rejects ancestor `node_modules` directories. Thus an app cannot
  use React or other packages from the Flow checkout by mistake.
  Current apps use `DIR/current/apps/<id>`. Historical apps use
  `DIR/apps/<id>`. `--prepare` only sets up the selected apps.
  Other runs also call `prepare` before they build.
- `--seed 42` sets the shuffle seed. Only `--trials N` enables timing.
  `--smoke` is an alias for the default check. Do not combine it with trials.
- `--output FILE.json` selects the report. Defaults in this directory are
  `build-check.json`, `edit-check.json`, `build-trials.json`, `edit-trials.json`
  and `prepare.json`. Build reports also have a Markdown copy. The defaults
  do not replace the published results.

The runner saves after each app. It exits with code 1 after any setup,
compiler or runtime failure. A failed row stops immediately. Other rows
continue. Check the report even if the exit code is zero: unavailable APIs
and missing original commands have a reason and no measurement.

### Live edits

`incremental.mjs` uses the same cache, app and tool filters, seed and release
paths. It runs one dev server at a time. Current Flow, Vein 0.5 and 0.6,
Vite, Rspack and Webpack have live adapters. The other tools
do not receive a simulated reload. The original lane is production only.

Read the [edit and recovery method](../README.md#read-the-warm-dev-results).
Check each edit kind and the separate recovery result. A `same` document
does not prove that the app kept its state. A missing probe has no score.
TodoMVC changes the header, the input shared by the header and item editor,
and the router entry. Each change adds or changes visible text. The state
probe checks an unsubmitted draft. On the recovery page only, an uncaught
compiler diagnostic that quotes the injected invalid string is expected.
Other uncaught errors still fail the check.
The Rspack dev server runs in a separate Node process. Its startup time
includes this process. A native abort fails the row, not the benchmark.

## Read a timed report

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

## Browser checks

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
not compiler output. If a historical SVGOMG check fails, a non-original build can retry with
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

`prepareApp(id, cache, current = true, compare = false)` from `./run.mjs` passes
`{ root, current }` to the app. Current-only arguments go in `flowArgs`,
for example `['--virtual', 'virtual:ID=src/local.js']`. Repeat the flag for
each module. Use paths relative to the app root for the disposable dev copy.
`productionFlowArgs` replaces `flowArgs` for production. `devArgs` adds
dev-only flags. `publicDir` supplies files for current builds and dev.
Build verifiers receive `mode` and the `files` snapshot in addition to
`page` and `url`. Set `project.flowBuildOnly` for a workload that has no
live or competitor adapter.
Current Flow build and dev commands resolve each `--alias FROM=TO`
target from the app root, including the disposable dev copy.
The runner rejects links and conflicts with emitted files.
The function returns `root`, `project`, absolute
`entry`, optional absolute `html` and `adaptedEntry`, `defines`, `aliases`,
`adaptations`, optional `original` and `staticDir`, `edits` and `verify`.
Omit `cache` to reuse the default. The module also exports `defaultCache`
and `checkCache(cache)`. Keep temporary working copies under the checked
cache, not the repository. `launchChrome()` and
`isolatedPage(browser, url)` from `./browser.mjs` support local dev checks.
For Actual, pass `{ userAgent: 'playwright' }` as the third argument.
Close the page context and browser after use. Run the focused tests with
`node --test realbench/oss/runner.test.mjs realbench/oss/incremental.test.mjs`.
