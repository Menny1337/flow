# RealBench OSS adapters

Use Node.js 26. From the repository root, install the locked tools without
package scripts. Keep optional dependencies: they contain the native binaries.

```sh
npm ci --prefix realbench/oss/tools --include=optional --ignore-scripts --no-audit --no-fund
VEIN05=/absolute/path/to/vein-0.5.0 VEIN06=/absolute/path/to/vein-0.6.0 \
  npm test --prefix realbench/oss/tools
```

The smoke tests skip a Vein release if its variable is absent. They do not
measure performance or verify a real application in a browser.

## Current comparison

Use the [comparison runner](../README.md#compare-current-builds-and-live-edits)
to select the prepared app inputs. It passes the original entry, aliases,
mode, providers, worker entries and styles to the adapters. Current Flow
uses `--alias` with absolute targets. The historical releases still need
matching `tsconfig.json` paths.

Flow runs as a native command. For the current apps, esbuild and Bun can
also use an API driver when the app needs plugins, workers or extra styles.
The `execution` field identifies the path for each build. Check `comparable`
and the reason before you compare times. For example, the Rspack adapter
does not preserve Excalidraw's lazy worker chunks. A dev adapter that builds
workers only at startup does not measure worker updates.

## Fresh processes

`index.mjs` exports `versions` (pinned versions by ID) and `command(options)`.
Use absolute paths for `root`, `entry`, `outdir`, optional `html`, and the
`flow`, `vein05` and `vein06` executables. Only the unpinned `flow` tool
receives `flowArgs` and an optional absolute `FLOW_SASS` executable path.
With `FLOW_SASS`, current Flow uses `PATH=/bin:/usr/bin` on macOS and
Linux for the Dart Sass launcher. Otherwise Flow uses an empty `PATH`.
Check the supplied binaries with `--version`
before measuring. Set `mode` to `development` or `production`. Each `defines`
value is a JavaScript expression string. Alias targets can be absolute or
relative to `root`. The mode sets `process.env.NODE_ENV` and production minification.

```js
const { cmd, args, cwd, env, adaptations, html } = await command({
  tool: 'esbuild', root, entry, outdir, mode: 'production',
  aliases: { '@': 'src' }, defines: { __APP__: '"example"' },
});
const child = spawn(cmd, args, { cwd, env: { ...cleanEnv, ...env } });
```

Start with an absent output directory. Time spawn through exit, not `command()`.
Record `adaptations` with each result. Use a clean environment without Node
options, compile caches, secrets or binary overrides.

The following table describes historical builds.

| ID | Process | Build differences |
| --- | --- | --- |
| `vein05`, `vein06` | Native executable, no host `PATH` | The CLI generates `index.html` and accepts an HTML template. Aliases require matching application `tsconfig.json` paths. |
| `esbuild` | Native executable | ESM splitting. Some lazy styles also appear in the entry CSS. |
| `bun` | Native executable | Can inline small CSS assets. With aliases, a CLI tsconfig replaces the application tsconfig. |
| `rolldown` | Node API | Lightning CSS processes local imports, URLs and default CSS Modules exports. Styles from all chunks go into one file. Unsupported CSS dependencies and `composes` fail the build. |
| `vite` | Node API | JS entry, one CSS file, no application Vite or PostCSS config, public directory copy or `.env` files. |
| `rspack`, `webpack` | Node API | SWC, native CSS, default CSS Modules exports and extensionless imports. Webpack does not minify CSS. Lazy chunks can have their own CSS. |

Flow and the pinned Vein releases return `html`, relative to `outdir`. For the other tools, supply the
same HTML template outside timing, load `bundle.js` as a module and link
`bundle.css` if present. Serve all chunks and assets. No adapter installs app
dependencies, runs the app's build scripts, or adds project-specific transforms.

## Persistent builds

`await warm(options)` creates an esbuild context or a Webpack or Rspack
compiler with memory cache. It returns `null` for other IDs. Keep one output
directory. Run `await session.rebuild()` once before measuring repeated
unchanged builds. Do not include setup or `await session.close()` in those
measurements. Close in `finally`. For edits, Rspack requires
`rebuild({ modifiedFiles, removedFiles })` with sets of canonical absolute paths.
An empty change set is not a file scan.

## Development servers

`dev.mjs` exports `await startDev({ root, prepared, tool })`. Use a disposable
app copy. `prepared.entry` and optional `prepared.html` are relative to `root`.
Pass `prepared.aliases` and `prepared.defines` as for builds. Supply an HTML
template without the entry script. The server injects the script and preserves
the template. Without a template, the page contains a `#root` element.

Vite uses its own client and the React plugin when React is installed. Webpack
and Rspack use their own dev servers with HMR and normal reload fallback.
Measure actual page updates and state retention, not just successful compilation.
Other IDs throw an error with `code: 'UNSUPPORTED'` in this adapter. Flow dev
is a separate runner lane. There is no simulated refresh.

The result has a loopback `url`, `diagnostics()` and async `close()`. Always
close in `finally`. Diagnostics contain the last 8,192 characters of server
errors since startup, not the current status. Compare before and after an
invalid edit. Verify recovery with a corrected page update. Vite can defer
an error until the browser requests the changed module.
