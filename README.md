# Flow

Flow is a native browser bundler written in Blood. It builds JavaScript, TypeScript, JSX and TSX apps. It can also build libraries with one or more entries. **The CLI and local dev server run without Node.js.** Flow does not check TypeScript types.

[Quickstart](#quickstart) · [CLI options](#cli-options) · [Libraries and named pages](#libraries-and-named-pages) · [Modules](#modules-and-resolution) · [Styles](#css-and-css-modules) · [Dev server](#dev-server) · [Tests](#tests) · [Benchmarks](#benchmarks)

## Quickstart

Start in the root of a Flow checkout. The [setup script](scripts/setup-blood.sh) installs Blood 0.0.28 in `.tools/blood/` in this checkout. It supports macOS on Apple silicon and Linux on x86-64 or ARM64. Use a POSIX shell with `curl`, `tar` and either `sha256sum` or `shasum`.

Build the CLI and start the [distance converter](examples/quickstart). This example needs no npm packages.

```sh
./scripts/setup-blood.sh
mkdir -p build
.tools/blood/bin/blood build main --release -o build/flow
./build/flow --version
./build/flow dev examples/quickstart/main.ts
```

Open the URL that Flow prints (default: `http://127.0.0.1:5173/`). The page shows **42.16 km** for 26.2 miles. Change the input to try the converter. Press Ctrl+C in the terminal to stop the server. If the port is busy, add `--port 0` to the `dev` command.

To build the same app for production, run:

```sh
./build/flow build examples/quickstart/main.ts --minify --hash --outdir build/site
```

Serve the full `build/site/` directory. Open `index.html` through your web server. `manifest.json` maps `bundle.js` and `bundle.css` to the files with hashes in their names.

### React demo

For [Pigment](examples/demo), install Node.js 26 with npm. Run these commands from the repository root after the compiler setup:

```sh
npm ci
npm run dev
```

Open the printed URL to edit a palette, copy colors or download the landscape as SVG. Stop the server before you run another command that writes to `dist/`.

- `npm run dev -- --port 8080 --outdir build/preview` changes the port and output directory.
- `npm run demo -- --minify` builds the production demo in `dist/`.
- `npm run build` compiles only the CLI. It uses `.tools/blood/bin/blood` if present. Otherwise, put Blood 0.0.28 on `PATH`.

### Use Flow in another project

After you compile Flow, run this command **in the Flow checkout**. It puts the [launcher](bin/flow) on `PATH` for this shell:

```sh
export PATH="$PWD/bin:$PATH"
flow --help
```

Then change to your project directory. Install the packages your app imports. The launcher uses `realpath` and `dirname` to find `build/flow`. It keeps your working directory. In the examples below, replace `src/main.ts` and other project paths with your files. Run one command at a time.

```sh
flow dev src/main.ts --spa --port 0
flow build src/main.ts --minify --sourcemap --hash
```

## CLI options

Put the entry first, directly after `build` or `dev`. Use **one file** or **one or more `--entry NAME=FILE` options**, not both. A single file builds a site by default. Named entries build libraries, but `dev` serves them as separate pages.

By default, a site contains `index.html` with a `#root` element and a deferred `bundle.js` script. Flow adds `bundle.css`, `assets/` and lazy chunks as needed. Use a separate output directory for each site.

### Build and dev

| Option | Use |
| --- | --- |
| `--outdir DIR` | Write files to `DIR` instead of `dist/`. |
| `--entry NAME=FILE` | Add a [named entry](#libraries-and-named-pages). Repeat for each entry. |
| `--html FILE` | Insert the script and stylesheet tags in your HTML template. Supply your own mount element. |
| `--sourcemap` | Write Source Map v3 files next to scripts and stylesheets. Maps include source content and can expose your source code. |
| `--define KEY=VALUE` | Replace a global identifier or dotted name. See [browser settings](#browser-settings). |
| `--condition NAME` | Add a package `imports` or `exports` condition. |
| `--alias FROM=TO` | Redirect a bare import and its subpaths, for example `--alias @=./src`. |
| `--virtual virtual:ID=FILE` | Map an exact import to a local file. Generate the file before you run Flow. |
| `--external NAME=TO` | Use a [host module](#host-modules-and-public-paths) instead of bundling a dependency. |
| `--public-path URL` | Set the base for chunks, assets and generated worker URLs. `--publicPath` is also valid. |
| `--plugin PATH` | Run an executable [build hook](HOOKS.md). Repeat in execution order. |
| `--loader:.js=jsx` | Enable JSX in `.js` explicitly. Flow already detects it by default. |
| `--jsx-import-source NAME` | Use `NAME/jsx-runtime` for automatic JSX. The default is `react`. |
| `--jsx=solid` | Use the browser renderer from `solid-js/web`. Install `solid-js` in the app. |
| `--css FILE` | Add a stylesheet before imported styles. Repeat in the required order. |
| `--css-url-prefix PREFIX` | Leave matching relative CSS asset URLs for the host to serve. Repeat for other prefixes. |
| `--sass-prepend FILE` | Add a shared [Sass](#sass) file before compilation. |
| `--sass-prepend-data TEXT` | Add inline SCSS before compilation. |
| `--worker URL=FILE` | Build a [worker](#workers) at a fixed relative `.js` URL. Repeat for each worker. |

### Build only

| Option | Use |
| --- | --- |
| `--minify` | Select production mode, compact JavaScript and CSS, shorten local names and remove unused code where safe. |
| `--hash` | Add eight hexadecimal digits from the BLAKE3 hash to bundle and chunk names. Write `manifest.json`. Rebuilds remove stale hashed bundles and chunks. |
| `--library FORMAT` | Build a library. Use `umd`, `cjs` (or `commonjs`) or `global`. `--library` alone selects UMD. |
| `--async-library` | Return a [readiness handle](#async-umd-libraries) for each named UMD entry. |
| `--async-library=thenable` | Return a readiness handle that resolves to the exports when awaited or passed to a promise resolver. |
| `--global NAME=VALUE` | Set a library entry's browser global. Repeat for each entry. |
| `--global-name NAME` | Set the browser global for a single library entry. |
| `--runtime NAME` | Set the key for shared library module instances. |
| `--manifest FILE` | Read a [host manifest configuration](#host-manifests) and write `manifest.json`, even without `--hash`. |
| `--static FROM=TO` | Copy a file or directory into the output. File destinations support `[contenthash]`. Repeat for each source. |
| `--locale LANG=FILE` | Copy a locale file. Repeat for each language. |
| `--locale-dir DIR` | Change the locale output directory from `locales/`. |
| `--manifest-template FILE` | Write `manifest.json` from a JSON template with output placeholders. |
| `--manifest-replace FROM=TO` | Replace literal text in template values. Requires `--manifest-template`. Repeat for other strings. |

### Dev only

| Option | Use |
| --- | --- |
| `--port PORT` | Listen on `127.0.0.1`. Use `0` for a free port. The default is `5173`. |
| `--spa` | Serve the page for a missing extensionless HTML route. File requests and Flow endpoints keep their usual behavior. |
| `--isolate` | Send `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` for features such as `SharedArrayBuffer`. The browser can block external resources. |

## Libraries and named pages

```sh
flow build --entry main=src/main.ts --entry search=src/search.ts \
  --global main=Host.Main --global search=Host.Search
flow build src/search.ts --library cjs --outdir build/cjs
flow build src/search.ts --library global --global-name Host.Search --outdir build/global
flow dev --entry main=src/main.ts --entry search=src/search.ts --spa --port 0
```

Use letters, digits, `_` and `-` in entry names. Do not start a name with `-` or `chunk-`. Names must be unique without regard to case. In `dev`, `ws` and `__flow` are reserved.

**Library builds.** The first command writes `main.js` and `search.js`. UMD supports both host `require()` and browser globals. The default global replaces hyphens with underscores and adds `_` before a leading digit. Use dotted identifiers for output globals, not bracket keys. Global or runtime options select UMD if you omit the format.

Flow emits `NAME.css` for imported styles. It prefixes chunks, assets and generated workers to avoid name conflicts. To emit HTML for a library, use a single entry with `--html FILE`.

Entries share module instances by canonical file path within the same runtime. The default runtime is scoped to the working directory, build mode and set of entry names. Use the same `--runtime NAME` to share instances across library builds on one page. Choose different names for independent hosts or versions. Explicit runtimes keep ES module exports conservative because later builds may request names not known to the current build.

**Dev pages.** `/` and `/index.html` select `main` (case-insensitive) or the first entry if there is no `main`. For `search`, use `/search`, `/search/`, `/search.html` or `/entries/search.html`. For an entry named `index`, use `/index` or `/entries/index.html`.

With `--spa`, `/search/results` falls back to the search page. Other unmatched page routes use the default entry. `--html FILE` supplies the same template to all dev pages. Changes to one entry can update only its page. Changes to shared scripts can reload multiple pages.

**Hooks.** In both commands, named entries give plugins `entryName`, `entryFile` and the original `entry` value. For multiple entries, Flow calls `emit` once per entry and once for all entries. Use the [aggregate request](HOOKS.md#output-emission) for shared files. Flow does not run Rspack loaders or plugins.

### Async UMD libraries

Use `--async-library` when a library must wait for a host service before it can expose its exports.

```js
// service.js
export const service = await globalThis.host.load('example-service');

// main.js
import { service } from './service.js';
export function answer() { return service.answer; }
```

```sh
flow build --entry api=main.js --library umd --async-library --minify --sourcemap
```

The UMD factory returns a handle, not the exports. In a browser, use `globalThis.api` after the script loads. In a CommonJS host, use the result of `require()` on the UMD file. If Node treats `.js` as ESM, put the output in a CommonJS package or use a `.cjs` extension. In an AMD host, use the value passed to the loader callback. Do not assume that AMD waits for a promise.

With `--async-library`, `await handle` returns the handle itself. Use `const api = await handle.ready` or let the host resource loader wait as shown below.

```js
// Host resource loader for example/api
let resource;
function loadApi(handle) {
  if (!resource) {
    resource = handle.ready.catch(error => {
      resource = undefined;
      console.error('example/api failed to initialize', error);
      throw error;
    });
  }
  return resource;
}

// In an async caller, after the browser loads api.js:
const api = await loadApi(globalThis.api);
console.log(api.answer()); // 42 if the service supplied { answer: 42 }
```

The first read of `ready` starts initialization. Concurrent reads share one promise. After success, `answer()` is synchronous. If initialization fails, show the load error instead of calling `answer()`. The loader logs and rethrows the original error and removes the failed promise from its cache. To retry, call `loadApi` with the same handle. Flow retries failed modules on the next read, not automatically. Modules that succeeded keep their state.

If an existing loader already resolves a promise with the UMD factory result, build with `--async-library=thenable` **instead of** `--async-library`. No loader change is needed:

```sh
flow build --entry api=main.js --library umd --async-library=thenable
```

```js
const api = await resource.load('api');
console.log(api.answer());
```

The raw handle still exposes `ready`. Awaiting the handle or resolving a promise with it starts or joins the same initialization. An AMD callback still receives the raw handle; passing it to a promise resolver is what waits for exports. A failed load rejects with the original error. To retry, resolve the handle again rather than reusing a rejected host promise.

Use `--entry NAME=FILE` and UMD output only. The option gives every entry a readiness handle. If no entry or dependency uses top-level `await`, `--minify` can remove unused modules as in a synchronous build. An explicit `--runtime` or a plugin disables this optimization for async libraries.

If any entry or dependency uses top-level `await`, Flow keeps static imports and re-exports for all entries. A static import cycle can use top-level `await`. If only dependencies outside the cycle use it, Flow waits for those dependencies and then runs the cycle synchronously.

Within an async cycle, Flow follows imports in source order. An import back to a module already on the evaluation stack links to its live bindings without waiting for it to finish. For example, a function can read an awaited `const` from a peer when called after `ready`. Reading that binding during startup before its initializer runs throws a `ReferenceError`. Entries share one initialization and see the cycle's exports only after all its members succeed. On failure, the next read of `ready` retries the whole cycle, keeping successful dependencies outside it.

An exported function can call `import('./panel.js')`. Flow does not download the chunk until the function runs. The import waits for the module and its dependencies, including top-level `await`. Concurrent calls share the download and initialization. If the download fails, call the function again to download the chunk again. If initialization fails, the next call retries the failed modules without a new download.

Do not use top-level `await` during worker startup or synchronous `require()` for a module that needs async initialization. Flow reports a circular wait if a directly awaited `import()` with a fixed path depends on the waiting module. Avoid indirect waits through callbacks or host promises, which Flow cannot detect. Do not export a callable `then` from the entry. A promise cannot deliver that object as a plain value. This output is UMD, not native ESM.

## Modules and resolution

Flow supports ES modules and CommonJS. It resolves relative imports from the importing file. Install package dependencies in the project that uses them.

By default, app bundles and UMD, CommonJS and global libraries start synchronously. Flow reports a build error for top-level `await`, including in imported modules. For named UMD entries, you can use [`--async-library`](#async-umd-libraries). Otherwise, move the operation into an `async` function. Call it from your app or export it and let the host wait for the returned promise. Other exports stay synchronous.

- **Aliases:** `--alias @=./src` maps `@/ui` to `./src/ui`. Use an absolute path, a `./` or `../` path from the working directory, or a package name. The longest matching slash-delimited prefix wins. Flow applies it once, before TypeScript and package lookup. Do not repeat a key.
- **Virtual modules:** `--virtual virtual:settings=src/settings.js` supplies `import settings from 'virtual:settings'`. Imports in that file resolve from its directory. Repeat the option for different IDs.
- **Package conditions:** Repeat `--condition NAME` to add conditions, including in workers. The key order in the package manifest sets priority, not the flag order. Imports, re-exports, `import()` and automatic JSX loads use `import`. `require()` uses `require`. Both also match `browser`, `module` and `default`.
- **Package paths:** Flow supports exact and wildcard `exports` and legacy folder mappings such as `"./src/": "./src/"`. It normalizes repeated slashes in package subpaths. This does not permit `..` traversal or access to unexported paths.
- **Browser overrides:** A package can use `"browser": {"./server.js": "./web.js", "util": false}` to replace a file and supply an empty module for `util`. These overrides apply to that package.

### TypeScript and JSX

Flow reads `compilerOptions.paths` and `baseUrl` from the nearest `tsconfig.json`. Comments are valid. `extends` can refer to a relative file or a package, including nested configurations. In an array, later parents take precedence. The child overrides its parents. A child `paths` map replaces the entire inherited map.

Resolve `baseUrl` from the file that declares it. Without `baseUrl`, path mappings start at the configuration that declares them. With `baseUrl`, Flow uses that base for mappings and bare imports. Unmatched bare imports can still resolve in `node_modules`. Missing or circular parent configurations cause errors. Dev watches inherited files outside the entry directory.

Run a separate type checker if you need diagnostics. Flow removes type assertions, type arguments, return types, overload signatures (with or without semicolons), abstract declarations and type-only imports. It keeps implementations, runtime fields and side-effect imports such as `import './setup'`. Flow removes class index signatures but keeps computed fields and methods. It removes the `?` marker from optional fields and methods, including quoted and decorated members.

Flow keeps native instance fields by default. With `compilerOptions.useDefineForClassFields: false`, it assigns constructor parameter properties first, then runs instance field initializers in declaration order, after `super()` in derived classes. Uninitialized public fields do not create own properties, and assignments can invoke inherited setters. An explicit `useDefineForClassFields` overrides `target`; otherwise an explicit target before ES2022 selects assignment mode. This setting does not downlevel JavaScript for older browsers.

Flow preserves arrow syntax and source-map alignment for multiline return types, type predicates and generic parameters on async arrows. Angle assertions preserve object-expression grammar in multiline arrow bodies, including nested generics, trailing commas and chained calls.

- `enum` and `const enum` produce runtime objects. Only numeric members have reverse mappings. Flow removes `declare enum` and `declare const enum`.
- Nested and merged `namespace` and legacy `module` declarations can export live values. Flow supports `import Alias = require('./module')`, `import Alias = Namespace.Member` and `export import Alias = ...`. `export = value` sets `module.exports`.
- Flow transforms **legacy TypeScript decorators** on classes, fields, accessors, methods and parameters. Abstract fields have no runtime slot, but their decorators still run. Decorator factory and callback expressions preserve automatic semicolon insertion and evaluation order. A class decorator can replace the class. A `tsconfig.json` option does not enable standard decorators.

Flow detects JSX in `.js`, `.jsx` and `.tsx`. JSX accepts whitespace after opening and closing tag delimiters, such as `< Title />` and `</ Title>`. Child spreads such as `<div>{...values}</div>` expand iterable children; an ordinary `<div>{values}</div>` passes the value as one child. TSX also accepts optional generic calls such as `list?.map?.<T>(fn)`. Solid mode uses Solid components and reactive props. It does not run the Solid Babel compiler or Vite plugins.

File directives override the CLI JSX settings. Use `/** @jsxImportSource preact */` for a different automatic runtime. Use `/** @jsxRuntime classic */` for `React.createElement`, or `/** @jsx jsx */` for an imported factory. The default classic fragment is `React.Fragment`. Change it with `/** @jsxFrag Fragment */`. An explicit `@jsxRuntime` takes precedence over `@jsx`.

### Dynamic imports in build and dev

`import('./panel.ts')` loads a chunk on demand if no static import includes the panel. Shared lazy dependencies use one module instance. For a variable filename, use one expression and a fixed extension, for example ``import(`./locales/${language}.json`)``. For a variable directory, use one expression for a single directory segment and keep the filename fixed, for example ``import(`./languages/${languageDir ?? language}/monaco.contribution`)``. Flow resolves a fixed filename without an extension using its normal file-extension rules; multiple inferred files cause a build error. Flow includes matching files in that directory only. No matches cause a build error. An unknown name at runtime rejects the promise.

Use `import.meta.glob()` for a map of lazy loaders. This example needs a `locale/fr.json` file at the package root. For synchronous builds, use a promise callback or put `await` inside an async function.

```js
const languages = import.meta.glob(['/locale/*.json', '!/locale/*_old.json']);
languages['/locale/fr.json']().then(module => console.log(module.default));
```

Use a string literal or an array of string literals. `/` starts at the entry package root, or the working directory if it contains the entry and there is no package. `./` and `../` start at the importing file. Use `*` or `?` in the filename only. No matches give an empty map. Flow does not support recursive patterns or glob options.

Flow leaves URL-valued dynamic imports native: `import('https://example.test/worker.js')`, ``import(`${url}`)``, ``import(`${base}/worker.js`)`` and ``import(`https://example.test/${name}.js`)`` do not resolve local files or create chunks. It also recognizes URL constructors (`import(new URL(path, base))`), `.href` values, `import.meta.resolve()` results, URL-returning accessors such as `asBrowserUri()` or `toURL()`, and local bindings initialized from these expressions. The `http:`, `https:`, `file:`, `data:`, `blob:` and `node:` schemes and protocol-relative `//host/...` URLs are left to the host; support depends on that host. Unavailable URLs reject the native import promise at runtime.

If the first expression is a relative string literal or a `const` initialized with one, Flow resolves the path locally. For example, with `const base = './locales'`, ``import(`${base}/${name}.json`)`` creates local chunks. A parameter named `base` in an inner function does not use the outer constant.

For arbitrary computed values that Flow cannot identify as URLs, opt in with `import(/* @vite-ignore */ url)` or `import(/* webpackIgnore: true */ url)`. These directives do not apply to `require()`. Relative paths and bounded local patterns still use Flow's normal resolution and diagnostics.

### CommonJS imports

Use a literal, a conditional with literal branches, or a bounded pattern:

```js
const data = require(flag ? './one.json' : './two.json');
const locale = require('dayjs/locale/' + language + '.js');
const record = require(`./${name}/data.json`);
const rules = require(`./data/${name}${suffix}.json`);
const versioned = require(`./${dataType}/${v2 ? 'v2/' : ''}${id}${suffix}.json`);
const path = flag ? `nested/${name}.json` : 'all.json';
const selected = require(`./data/${path}`);
```

Flow bundles the possible files but loads only the selected module, synchronously. A single path expression can span directories below a fixed directory when the call or a stable variable initializer fixes the filename extension, as in `./data/${path}` above. Package filename patterns with non-JSON extensions stay within one segment unless a stable initializer supplies the path suffix. Filename patterns can contain multiple expressions when the fixed text and extension bound one filename segment. A conditional can add a known directory such as `v2/` or omit it, and can be combined with a variable top-level directory and filename expressions. Other directory patterns stay within one segment. An existing directory with no matches is allowed for `require()`; a missing runtime choice throws `Unlinked dependency`.

Local declarations and parameters named `require` keep their own meaning. An unguarded `require(url)` with an arbitrary path is a build error. Host checks such as `typeof require === "function" ? require(url) : import(/* @vite-ignore */ url)` test the host loader, not Flow's loader. Flow also recognizes Node-only blocks guarded by `typeof process.versions.node === "string"`.

For AMD calls such as `require([id], onLoad, onError)` or `require(['./worker'], onLoad)`, Flow passes the array and callbacks to the host's `globalThis.require`. Flow does not bundle the IDs, even if they are string literals. The host must supply the loader if the call runs.

### Browser settings

| Command | `process.env.NODE_ENV` and `import.meta.env.MODE` | `import.meta.env.DEV` | `import.meta.env.PROD` |
| --- | --- | --- | --- |
| `dev` or `build` | `"development"` | `true` | `false` |
| `build --minify` | `"production"` | `false` | `true` |

`import.meta.env.BASE_URL` defaults to `"/"` and `SSR` to `false`. Flow does not load `.env` files or copy host variables into `import.meta.env`. Unset values are `undefined`. Define public values only. **Do not put secrets in the bundle.**

```sh
flow build src/main.ts --define 'import.meta.env.VITE_API_URL="/api"' --define FEATURE_X=true
```

Keep the inner quotes for a string value. The last definition for a key wins. Flow skips comments, string literals, property names and local bindings.

### Production builds

Flow folds constant branches. With `--minify`, it can skip unreachable dynamic imports such as `if (import.meta.env.DEV) import('./debug.js')`. Static imports still need valid targets.

Flow can remove unused exports across named ES module imports and re-exports, including mixed ES module and CommonJS `export *` chains, with or without source maps. Multi-entry libraries combine named demand before pruning shared modules, so the entry loaded first cannot hide another entry's exports. Named library outputs still embed their static shared dependencies separately; they are not emitted as a shared static chunk.

In a static ES module cycle, Flow follows named imports through the cycle before it removes unused `export *` branches. A type-only module that emits no code adds no exports. Flow keeps possible exports when a name is ambiguous or code can inspect the whole namespace. Flow checks package `sideEffects` patterns and the dependencies of each branch to preserve observable effects, live bindings and evaluation order.

`/*#__PURE__*/` or `/*@__PURE__*/` marks a call or constructor as free of effects. Flow still checks the callee and arguments for effects, including CommonJS getters. Shortened local names stay distinct from imports. Source maps include original names for renamed local identifiers. Minified library maps retain the original token columns and names for rewritten import references, including aliases and shorthand.

## Assets and workers

Import JSON for its data. Import an image or font for its output URL. These forms give you more control:

| Expression | Result |
| --- | --- |
| `new URL('./font.woff2', import.meta.url)` | A `URL` for the copied file. Flow keeps the query and fragment. |
| `import url from './icon.svg?byUrl'` | A URL for the copied asset, relative by default. |
| `import text from './icon.svg?byContent'` | UTF-8 text. This import does not copy the file. |
| `import url from './news.json?url'` | An absolute URL for the original file, suitable for `fetch()`. |

### Workers

```js
import Coordinator from './coordinator.ts?sharedworker';
import jobUrl from './job.ts?worker&url';

const shared = new Coordinator({ name: 'jobs' });
shared.port.postMessage('ready');
const worker = new Worker(jobUrl, { type: 'module' });
```

Flow also bundles a script at a literal relative path in `new Worker(new URL('./job.js', import.meta.url))`. Unlike `?url`, `?worker&url` bundles static dependencies.

For `new Worker('js/job.js')`, use `--worker js/job.js=src/job.ts`. The URL stays relative to the output directory, even with `--hash` or `--public-path`. Use static scripts and JSON in worker bundles. Do not use split chunks or asset imports there.

`import.meta.url` identifies the output script that contains the module. A lazy entry can export this URL and run as a worker. Keep it in a separate chunk and guard worker code with `typeof window === 'undefined'`. It can use shared lazy chunks, but not the page bundle or nested dynamic imports.

## CSS and CSS Modules

Use `import './theme.css'` to add styles to the page. Flow combines styles from static and lazy modules in one stylesheet. It inlines local `@import` rules and copies relative `url()` assets to `assets/`. Missing local assets cause an error. Use `import css from './theme.css?inline'` to get processed CSS as a string instead.

If the host serves some assets, keep their URLs unchanged:

```sh
flow build src/main.ts --css-url-prefix ./static/ --css-url-prefix ../shared/
```

`static/` and `./static/` match `./static/icon.svg`, not `staticity/icon.svg`. Use `--css-url-prefix '*'` for all relative asset URLs. Flow does not copy, watch or apply `--public-path` to matching assets. It keeps quotes, escapes, queries and fragments. This also applies to Sass output and `?inline`, not CSS `@import` or JavaScript imports.

Flow moves external CSS imports to the start of the stylesheet. It combines nested named layers, `supports()` conditions and media queries. It rejects changes to layer order, anonymous enclosing layers, anonymous layers inside named layers and unsupported negated media types. Two media lists can produce at most 16 pairs before filtering.

Use `.module.css` for local class names:

```js
import styles, { card } from './ui.module.css';
document.querySelector('#root').className = card; // Same as styles.card
```

Flow uses the file path relative to the entry directory to scope classes. In `:global(.theme) .card`, only `.card` is local. Use one selector per `:global()` or `:local()` and do not nest them. IDs and keyframes stay global. Flow does not support composition, ICSS or `@value`.

### Sass

For `.scss` or `.sass`, install [standalone Dart Sass](https://github.com/sass/dart-sass/releases). Put `sass` on `PATH` or set `FLOW_SASS` to its executable path. Plain CSS needs no Sass compiler. Use the file extension in imports. Use `.module.scss` or `.module.sass` for local classes.

```sh
flow build src/main.scss --sass-prepend shared/variables.scss --sourcemap
flow dev src/main.ts --sass-prepend-data '$staticFolderHash: "preview";'
```

Repeat or combine the options in the required order. Use SCSS syntax for inline data, even for indented `.sass` files. A file prelude resolves its imports from its own directory. Inline data resolves them from the Sass entry. The declarations also reach `--css` and `?inline` entries, `@use` modules and legacy imports that declare `@use` or `@forward`. Flow emits prelude CSS once per Sass entry.

Flow reuses a `sass --embedded` process. After relative lookup, Sass searches `node_modules` from the entry stylesheet up to the filesystem root. Use `@use '@scope/package'` or a path such as `@use '@scope/package/theme.css'`. Legacy `@import '~package/dist/theme'` also works. Sass load paths do not use package export maps, JavaScript aliases or loader plugins.

Flow uses Sass source maps to find relative assets. It checks the mapped source directory first, then the entry stylesheet directory. Dev checks loaded Sass files outside the entry directory, including files in `node_modules`.

## Host integration

### Host modules and public paths

Use `--external` for a module the host supplies. No local installation is necessary. Repeat the option for different modules. Exact names take priority over slash-delimited prefixes. Externals take priority over aliases.

```sh
flow build src/main.ts --external react=global:React
flow build src/main.ts --external 'host=umd:Host["@scope/host"]|@scope/host'
flow build src/main.ts --external 'remote=module:https://cdn.example/remote.js'
flow build src/main.ts --public-path /cdn/ --hash
```

- `global:Host.UI` reads from `globalThis`. `React` alone means `global:React`. Use `Host["a.b"]` for a single key with a dot. Single quotes also work. Escape a matching quote or backslash with `\`. A subpath such as `host/sub` adds `.sub` to the global path.
- `commonjs:react` calls the host's `require`. `umd:Host.React|react` uses host `require` when available. Otherwise it uses the global. The text after `|` is the CommonJS module ID.
- `module:` uses native browser `import()`. Static imports are not supported for this target.

`--public-path` accepts an HTTP(S) URL, a root-relative directory or a relative directory. Flow applies the base to lazy chunks, imported assets, CSS asset URLs and generated worker URLs. It still writes files to `--outdir`. Use a root-relative or absolute base if the page and its assets are in different directories.

### Host manifests

With `--hash` alone, `manifest.json` is a flat map of logical names to output names. For a structured manifest, save a configuration such as this one in `host.json`:

```json
{
  "routes": { "search": "search" },
  "assets": { "app": "search.js" },
  "static": { "public": "." },
  "locales": { "en": "i18n/en.json" },
  "localeDir": "locales"
}
```

```sh
flow build --entry search=src/search.ts --manifest host.json --hash
```

Source paths in `host.json` start at the configuration directory. Destinations start at the output directory. The example copies the contents of `public/` and writes `locales/en.json`. Flow rejects symlinks and output collisions. You can also use `--static public=. --locale en=i18n/en.json` with paths from the working directory.

The output has `files`, `routes`, `assets`, `languages`, `locales` and `static` fields. Flow resolves route and asset values that match entry or output names. It adds missing locale keys to `languages`. Locale files keep their extension. Use `{ "file": "i18n/fr.js", "output": "translations/fr.js" }` for a custom destination.

To keep a different schema, save a JSON template such as `{"script":"{{output:main.js}}","path":"STATIC_HASH/{language}"}` in `template.json`. Flow replaces output tokens and explicit literal matches in string values. It keeps `{language}`. Invalid JSON and unknown outputs cause errors.

```sh
flow build --entry main=src/main.ts --hash --manifest-template template.json \
  --manifest-replace STATIC_HASH=abc123
```

For a prebuilt vendor script or locale file, put `[contenthash]` in the destination. Flow replaces it with the first eight hexadecimal digits of the file's BLAKE3 hash, even without `--hash`. Use the original destination in `assets`, `routes` or a template token such as `{{output:vendor/lib.[contenthash].js}}`. The structured manifest maps that pattern to the emitted path in `files` and lists the actual path in `static` or `locales`.

```sh
flow build --entry main=src/main.js --entry tools=src/tools.js --library umd \
  --minify --hash --outdir dist/pkg --public-path https://cdn.example.test/pkg/ \
  --external lib=global:Lib --static 'lib.js=vendor/lib.[contenthash].js' \
  --locale fr=i18n/fr.js --locale-dir 'locale/[contenthash]' \
  --manifest-template template.json
```

This writes one `dist/pkg/manifest.json` from the template. For example, `{"main":"{{output:main}}","tools":"{{output:tools}}","vendor":"{{output:vendor/lib.[contenthash].js}}","fr":"{{output:locale/[contenthash]/fr.js}}"}` references all four files. Load the vendor script before the entries. `--public-path` sets the URL base for lazy chunks, not the paths in the manifest.

The same token works in `static` file destinations, locale `output` and `localeDir` in `--manifest` configurations. Directory copies keep literal filenames and cannot use a hashed destination. Flow does not prune old copies or extract a shared vendor bundle.

## Dev server

The server listens only on `127.0.0.1`. It accepts `GET` and `HEAD` with a `Host` of `localhost` or `127.0.0.1`, optionally with the server port. It watches the entry directory and can extend the watch to related project files. It skips the output directory, `build`, `node_modules` and tool directories during normal scans.

Flow checks resolved external dependencies separately. It does not serve their directories. If a missing external import does not trigger a rebuild after you create it, save the importing file. An initial build failure returns HTTP 500 with a reload client.

### Hot module replacement

Flow swaps styles without a page reload if the CSS Module exports stay the same. If the class exports change, Flow reloads the page to update JavaScript bindings.

For **React DOM** refresh, use the development renderer. Put static imports first. Export only named function components or `const` arrow components with capitalized names. Keep imports, parameters, helpers and hook setup unchanged. Edit the returned JSX. React can keep state if element types and keys stay compatible. A single component can use a separate default export or `React.memo` without a custom comparison function.

For **Solid**, change literal text that is the only child of a native element, for example `<span>Ready</span>` to `<span>Done</span>`. Keep markup, props and component logic unchanged.

Automatic refresh does not cover entry scripts, mixed exports, classes or changes to hook setup. To handle updates yourself, guard `import.meta.hot`. It is `undefined` in builds.

```js
const hot = import.meta.hot;
let count = hot?.data.count ?? 0;
const button = document.createElement('button');
document.querySelector('#root').replaceChildren(button);
button.textContent = String(count);
button.onclick = () => { button.textContent = String(++count); };

if (hot) {
  hot.accept();
  hot.dispose(data => {
    data.count = count;
    button.onclick = null;
  });
}
```

`hot.accept()` accepts a replacement of this module. An optional callback gets the new exports. Use `hot.accept('./panel.js', next => next.render())` for a direct dependency. For an array of specifiers, the callback gets exports in the same order. `hot.dispose()` registers cleanup with persistent `hot.data`. `hot.invalidate()` reloads the page.

Flow can replace one loaded script at a time, including a lazy module. Dependencies and export names must stay the same. If the module does not accept itself or qualify for refresh, all loaded direct importers must accept it. Changes to worker code, JSON files, cycles and failed updates can cause a full reload.

Use `hot.on(event, callback)` and `hot.off(event, callback)` for `vite:beforeUpdate`, `vite:afterUpdate`, `vite:error` and `vite:beforeFullReload`. A listener does not accept an update. Flow removes listeners when it replaces the module.

### Host WebSocket transport

The generated client uses server-sent events (SSE) at `/__flow/events` and falls back to polling `GET /__flow`. Set `globalThis.__flowDevTransport = 'websocket'` before the injected script to use `/ws` instead. The client polls while disconnected and retries the connection.

`GET /__flow` returns `version`, `previous`, `error`, `cssOnly`, `rebuildMs`, `hot`, `refresh`, `paths` and `entryName`. For a hot update or CSS swap specific to one named entry, `entryName` identifies that entry. It is `null` for shared or positional changes.

Connect to `ws://127.0.0.1:5173/ws` with the actual server port. Use WebSocket 13 with no subprotocol, `flow-hmr` or `vite-hmr`. Flow prefers `vite-hmr` if you offer both. If present, `Origin` must use HTTP(S) and `localhost`, `127.0.0.1` or `[::1]`. The limits are 32 WebSocket clients, 32 SSE clients and 64 KiB per incoming WebSocket frame or fragmented message.

Each connection gets `{"type":"connected"}` and a `flow:state` custom event with the current snapshot in `data`. Later messages use `update` (`js-update` or `css-update`), `error` (`err.message`) or `full-reload`, followed by `flow:state`. Flow answers `{"type":"ping"}` with `{"type":"pong"}`.

On reconnect, Flow sends the current state, not missed events. Ignore an unchanged version. If `previous` does not match the active version, reload the page. Only the current update factory is available at `/__flow/hot.js?v=<version>`.

## Tests

Run these commands from the repository root after the compiler setup. The JavaScript tests need Node.js 26 and npm.

```sh
.tools/blood/bin/blood check
.tools/blood/bin/blood lint
.tools/blood/bin/blood test
npm ci
npm test
```

`npm test` rebuilds the CLI and runs `tests/` and `verification/`, not the Blood tests. Set `FLOW_SASS` to the standalone Dart Sass executable for the optional Sass cases. For optional Chrome cases, install the compatibility dependencies below and set `FLOW_PLAYWRIGHT="$PWD/compatibility/node_modules/playwright/index.mjs"` in the environment of `npm test`.

For the separate [browser compatibility tests](compatibility/README.md), install Google Chrome and run:

```sh
npm run build
npm ci --prefix compatibility
npm test --prefix compatibility
```

## Benchmarks

The [recorded RealBench results](realbench/oss/results/README.md) are for **Vein 0.7.0**, before the rename to Flow. They cover eight configured app entries, not full deployments. Two measured trials per build do not establish a stable ranking or show current Flow performance.

- [RealBench OSS](realbench/oss/README.md#check-a-change) checks apps in Chrome. The default is one correctness pass, not a timed comparison. See [comparison options](realbench/oss/README.md#compare-current-builds-and-live-edits) for build times and visible edits.
- [Pigment](realbench/README.md) measures fresh builds and the time from an edit to a server notification, not a visible browser update. Follow its separate setup instructions for Chrome, Playwright and demo dependencies.
- The [synthetic runner](benchmarks/run.mjs) checks generated JavaScript and TypeScript graphs. After `npm ci --prefix benchmarks`, use `node benchmarks/run.mjs --smoke` for competitors only. `node benchmarks/run.mjs --trials 2` includes the current release binary in `build/flow`. It measures fresh processes, rotates tool order and checks output outside the timed step.

### Profile a multi-entry bundle

Use the same entry list, externals, defines and output format for both tools. Build with `--minify --sourcemap`, then compare raw bytes, gzip level 9 and source-map attribution. The profiler is a Node.js diagnostic tool, not a runtime dependency of Flow or its dev server:

```sh
node scripts/profile-bundle.mjs path/to/main.js path/to/search.js
node scripts/profile-bundle.mjs --sources path/to/main.js
node scripts/profile-bundle.mjs --compare before/ after/
node scripts/profile-bundle.mjs --compare --limit 20 --fail-on-increase before/main.js after/main.js
python3 -c "import gzip,sys; print(len(gzip.compress(open(sys.argv[1],'rb').read(),mtime=0)))" path/to/main.js
FLOW_BUNDLE_BENCHMARK=1 npx -y node@26 --test tests/multi-entry-pruning.test.mjs
FLOW_BUNDLE_BENCHMARK=1 npx -y node@26 --test tests/profile-bundle.test.mjs
```

The profiler reads each adjacent `.js.map` when present. It groups public packages by package name and all local sources under `local` by default; `--sources` opts into file-level labels for local debugging and package subpaths. Do not publish private source paths or data. Mapped bytes cover generated UTF-8 spans between source-map segments; generated-only spans and line endings remain unmapped. `raw - mapped` is not a source attribution and can include the runtime and generated code. Use the same gzip implementation for before/after comparisons; the Python command above provides a reproducible alternative.

`--compare` accepts two files (even with different names) or two output directories. Directory comparison matches top-level `.js` files by basename, ignores adjacent maps, and rejects unmatched files; omit `--hash` for stable names. The JSON report contains per-file and aggregate raw/gzip deltas, a `files` list, an `increased` list and changed source groups sorted by absolute byte delta. `--limit N` shows the largest N groups (default 10; `0` shows all); `--fail-on-increase` exits 1 if any matched file grows in raw or gzip bytes. The gzip total is the sum of separately compressed outputs, not a single archive. When either side lacks a map, its mapped/unmapped deltas and groups are unavailable (`null` and `[]`); raw and gzip still compare. An aggregate mapped total is `null` if any file lacks a map. Package names are still reported without `--sources`.

The public [multi-entry pruning fixture](tests/fixtures/multi-entry-pruning) adds 32 unused exports. With Node.js 26 and gzip level 9, mapped `main.js` fell from 82,306 raw / 53,932 gzip bytes to 3,509 / about 1,350 in v0.7.9. Compact wrappers now reduce it to 2,965 / about 1,200 without host configuration.

The separate [profile fixture](tests/fixtures/bundle-profile) builds two minified/mapped UMD entries, then repeats with an explicit `--external @fixture/icons=global:Fixture.Icons`. It verifies named-entry exports, icon and shared-module identity, and a bundled side effect in both load orders. This test requires a host that supplies the package. It reduces `main.js` from 10,344 / about 7,440 to 2,119 / about 1,030 and `search.js` from 10,350 / about 7,440 to 2,125 / about 1,035 (raw / gzip bytes). The `@fixture/icons` group contributes 8,326 mapped bytes to each baseline entry and zero after externalization. Gzip can vary by a few bytes because Flow hashes paths in the generated runtime.

The v0.7.9 downstream `example/main.js` benchmark remains 2,959,478 raw / 634,968 gzip bytes versus Rspack 32,453 / 12,067 (about 91x raw / 53x gzip); v0.7.7 was 3,026,312 / 647,026. The v0.7.9 source map attributes 1,649,609 generated bytes; the remaining 1,309,869 are not assigned to a source. The largest mapped contributors included a common service module (175,795), fabric icon names (76,487), `mobx` (54,011), Fluent component packages and `rxjs` (44,140); `@fluentui/react-icons` accounted for only 8,430. The downstream icon and runtime-metadata loaders are unported; the benchmark uses explicit externals. Host-specific transforms and external mappings must be supplied explicitly: Flow does not run Rspack loaders or plugins and cannot infer which packages a host provides. Use `--external` or a Flow `--plugin` when those contracts are known; an external module's side effects are the host's responsibility. Source-map spans cannot establish exact application parity, and the synthetic fixture does not close the remaining downstream gap.
