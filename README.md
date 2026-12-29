# Flow

Flow v0.7.2 is a native browser bundler written in Blood. It builds and serves JavaScript, TypeScript, JSX and TSX apps. It can also build libraries with multiple named entries. **The native CLI does not need Node.js at runtime.**

Flow is local-only: the CLI runs locally against files on disk, and the built-in dev server binds exclusively to `127.0.0.1`.

Flow was previously named Vein. Rebuild the CLI and update scripts to use `bin/flow` or `build/flow`. Use `FLOW_SASS` for Dart Sass and `FLOW_PLAYWRIGHT` for browser tests. Dev server clients use `/__flow`, `/__flow/events` and `/ws`.

## Try it

Use Blood 0.0.25 to compile Flow. Run `./scripts/setup-blood.sh` to install or update the compiler in this checkout. If there is no local compiler, the build can use Blood 0.0.25 on your `PATH`. Use Node.js 26 with npm for the convenience scripts, demo dependencies (`react`, `react-dom`), tests and benchmarks.

```sh
./scripts/setup-blood.sh
npm ci
npm run dev
```

Open [127.0.0.1:5173](http://127.0.0.1:5173) to try **Pigment**, the React demo in `examples/demo`. Browse six palettes, edit swatches to recolor the landscape, copy hex values or CSS variables, and download the SVG. Edits last until page reload and all assets are local.

- `npm run build` compiles the native CLI to `build/flow`. It checks `.tools/blood/bin/blood` first, then `PATH`.
- `npm run demo` builds the demo into `dist/`. Append `-- --minify` for production JavaScript and CSS.
- `npm run dev -- --port 8080 --outdir build/preview` overrides the dev server port and output directory.
- `npm test` rebuilds `build/flow` and runs `tests/*.test.mjs` and `verification/*.test.mjs`. Run `.tools/blood/bin/blood test` separately for Blood unit tests.

To run the [browser compatibility tests](compatibility/README.md), install Google Chrome and run these commands from the repository root:

```sh
npm run build
npm ci --prefix compatibility
npm test --prefix compatibility
```

The tests run three React apps, a Solid app and a native import fixture in Chrome. They check default builds, minified builds and the dev server with React Router 7, Zustand, Radix Dialog, Zod and CommonJS.

## Bundle and serve your app

Run the compiled native binary directly with no Node.js runtime dependency:

```sh
./build/flow build examples/demo/main.tsx [--minify] [--hash] [options]
./build/flow dev examples/demo/main.tsx [--port PORT] [options]
./build/flow dev --entry main=src/main.ts --entry search=src/search.ts --port 0
```

Use `--port 0` with `dev` to select a free local port. The default output directory is `dist/` and the default dev port is `5173`. Check the installed version with `./build/flow --version` (`flow 0.7.2`).

From another project, you can invoke the launcher with the actual path to your checkout (it resolves entry and output paths relative to your current directory):

```sh
/path/to/flow/bin/flow build src/main.tsx --minify
/path/to/flow/bin/flow dev src/main.tsx --port 8080
```

Serve the entire output directory together. By default, Flow generates `index.html` with a `#root` mount and deferred `bundle.js`, plus `bundle.css` and `assets/` when needed.

### Flags

- `--outdir DIR`: Write files to this directory (default: `dist/`).
- `--entry NAME=FILE`: Use repeatable named entries in `build` or `dev`. Do not combine this flag with a positional entry. Named builds default to UMD libraries; named dev entries are standalone sites.
- `--condition NAME`: Enable an additional condition for package `imports` and `exports` in builds, dev and workers. Repeat the flag for different names. Flow checks active conditions in the order in the package manifest, not the order of the flags. JavaScript imports, re-exports, `import()` and generated JSX runtime loads enable `import`. A `require()` call enables `require` instead. Both forms also match `browser`, `module` and `default`. If you use both forms for the same package, the package can supply two different modules.
- `--alias FROM=TO`: Redirect a bare import in `build`, `dev` and workers. For example, `--alias @=./src` maps `@/ui` to `./src/ui`. Use an absolute path, a path that starts with `./` or `../` from the working directory, or a package name from the importing file. Flow uses the longest exact or slash-separated prefix once, before TypeScript and package lookup. Do not repeat a key.
- `--external NAME=TO`: Keep a host-provided module out of the bundle. Use `global:Host.React`, `global:Host["@scope/host"]`, `commonjs:react`, `umd:Host.React|react`, or `module:https://cdn.example/host.js`. A bare target such as `React` means `global:React`. Repeat the flag for different modules; exact matches beat slash-delimited prefixes. Externals take precedence over aliases and do not require local installation.
- `--public-path URL` (`--publicPath` also accepted): Set the runtime base for lazy chunks, assets and generated worker URLs. Use an absolute URL, a root-relative directory such as `/cdn/`, or a relative directory. Relative paths resolve against the bundle script URL; output files are still written to `--outdir`.
- `--plugin PATH`: Run an executable Flow build hook in `build` or `dev`. Repeat the flag for ordered transforms, virtual module generation, output emission and dev invalidation. See [Flow build hooks](HOOKS.md) for the native JSON protocol; Flow itself does not require Node.js.
- `--loader:.js=jsx`: Explicitly enable JSX in `.js` files, including dependencies. JSX in `.js` is detected automatically by default, alongside `.jsx` and `.tsx`; JavaScript regexes and comparisons retain their normal meaning.
- `--jsx=solid`: Use the browser renderer from `solid-js/web` for all JSX in the build or dev server. Install `solid-js` in the app. Flow uses Solid components, reactive props and DOM elements, not the React runtime. This flag does not run Vite plugins or the Solid Babel compiler.
- `--jsx-import-source NAME`: Use `NAME/jsx-runtime` for automatic JSX in builds, dev and workers. The default is `react`. Both `--jsx-import-source NAME` and `--jsx-import-source=NAME` are supported. Per-file pragmas override this option and `--jsx=solid`.
- `--minify` (`build` only): Compact CSS, set `process.env.NODE_ENV` to `"production"`, remove unused ESM code and shorten local names. Keep object keys, shorthand properties, globals and names visible to `eval`. Local bindings can shadow imports, including nested functions and switch-case `var` declarations.
- `--define KEY=VALUE`: Replace global constants in `build` and `dev`. Repeat the flag for each value, for example `--define __VERSION__='"0.7.2"' --define FEATURE_X=true`. Flow skips string literals, comments, object keys, property names and local declarations. Invalid definitions cause a nonzero exit.
- `--virtual virtual:ID=FILE`: Supply a local module for an exact import in `build` or `dev`. For example, use `--virtual virtual:pwa-register=src/generated/register.js` after you generate the registration client. Repeat the flag for different IDs. File paths start at the working directory. Imports inside the file resolve from its directory. Keep providers inside the working directory for live edits. Flow does not run the generator or create the service worker.
- `--sourcemap`: Write a Source Map v3 file next to each script and stylesheet, for example `bundle.js.map`, `chunk-lazy.js.map` and `bundle.css.map`. Each output has a `sourceMappingURL` comment. Maps contain `sources`, `sourcesContent`, `names` and column mappings. Minified JavaScript maps include original names for renamed local identifiers.
- `--html FILE`: Add a deferred bundle script and, if available, the stylesheet link to your HTML template. Flow keeps custom markup, titles and metadata. Without this option, Flow uses its `#root` template.
- `--css FILE`: Include a stylesheet without a JavaScript import. Repeat the flag to add files in order before imported styles. Flow resolves font and image URLs relative to each stylesheet.
- `--css-url-prefix PREFIX`: Keep matching relative CSS `url()` values unchanged for host-managed assets. Repeat for multiple prefixes; use `*` to preserve all relative CSS asset URLs. This applies to build and dev, including Sass and `?inline`; it does not change JavaScript asset imports or CSS `@import`.
- `--sass-prepend FILE`: Prepend a shared Sass file to each compiled Sass entry and its imported Sass modules. Repeat it to add files in order. Paths resolve from the working directory; dev watches the files for edits.
- `--sass-prepend-data TEXT`: Prepend inline SCSS to each compiled Sass entry and module. Use either syntax for the flag; quote the text for your shell. Repeat it or combine it with `--sass-prepend` in command-line order. The inline syntax is SCSS, including when compiling indented `.sass` files.
- `--worker URL=FILE`: Build a separate script for a web worker. For example, use `--worker js/job.js=src/job.ts` for `new Worker('js/job.js')`. Repeat the flag for each worker. Use a relative `.js` URL under the output directory. The URL stays the same with `--hash`. Worker entries support static script and JSON dependencies, not split chunks or asset imports.
- `--hash` (`build` only): Add eight hexadecimal BLAKE3 digits to bundle and chunk filenames. `manifest.json` lists the output names for scripts, styles and maps. Rebuilds remove stale hashed bundles and chunks.
- `--manifest FILE` (`build` only): Emit a host manifest and copy configured static and locale files. `--static FROM=TO` and `--locale LANG=FILE` are repeatable CLI equivalents; `--locale-dir DIR` overrides the default `locales/` output directory.
- `--manifest-template FILE` (`build` only): Preserve an arbitrary host JSON manifest schema while resolving `{{output:NAME}}` placeholders. Use repeatable `--manifest-replace FROM=TO` for explicit literal substitutions.
- `--port PORT` (`dev` only): Listen on `127.0.0.1` (default: `5173`, `0` for a free port).
- `--spa` (`dev` only): Serve `index.html` for a missing page route without a file extension. Use this option for client-side routing. File requests and the `/__flow/` endpoints keep their normal behavior.
- `--isolate` (`dev` only): Send `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` for apps that need `SharedArrayBuffer`. The browser can block external resources that do not permit this use.

### Named entries and library builds

Use repeatable `--entry NAME=FILE` flags to build several named entries in one invocation. Named builds default to UMD; choose `--library cjs` for CommonJS or `--library global` for a browser global. A single positional entry can also use `--library`: `flow build src/search.ts --library` writes `search.js`. The existing site build without library flags is unchanged.

```sh
flow build --entry main=src/main.ts --entry search=src/search.ts \
  --global main=Host.Main --global search=Host.Search --outdir dist
flow build src/search.ts --library cjs --outdir dist
flow build src/search.ts --library global --global-name Host.Search --outdir dist
```

Named output is `NAME.js` (or `NAME.<hash>.js` with `--hash`). Library builds do not emit HTML unless a single entry explicitly supplies `--html FILE`. Imported styles become `NAME.css`; assets, lazy chunks and generated workers use entry-specific prefixes to avoid collisions. The hash manifest maps logical names to emitted files. Entry names use letters, numbers, `_` and `-`; the `chunk-` prefix is reserved, as are `ws` and `__flow` for dev routes.

UMD entries can be loaded with `require()` or as browser globals. The default browser name is the entry name with `-` replaced by `_`; use `--global NAME=GLOBAL` for named entries or `--global-name GLOBAL` for one entry. Dotted global names such as `Host.Search` are supported. `--library` can be omitted for named entries; `--global` and `--runtime` imply UMD when no format is supplied.

Named entries in one build share module instances by canonical file path, including modules reached through different entries or lazy chunks. For separate build invocations that will share a page, pass the same `--runtime NAME`; use distinct names for independent hosts or versions. The registry is process/page-local and does not change the standalone site runtime.

Named `dev` entries are standalone sites, not UMD libraries. They use `NAME.js`, `NAME.css` and matching `.map` files when `--sourcemap` is supplied. Lazy chunks use `chunk-NAME-*.js`, and copied assets and generated workers are prefixed by entry name to avoid collisions. The default `/` and `/index.html` select `main` when present (case-insensitive), otherwise the first entry. Each entry also has `/<name>`, `/<name>/` and `/<name>.html` pages; `/entries/<name>.html` is an alias. The `index` entry uses `/index` or `/entries/index.html` so it does not replace the default `index.html`. With `--spa`, missing extensionless routes under `/<name>/` fall back to that entry's page; other missing extensionless page routes use the default. `--html FILE` applies the same custom template to every named dev page.

Named dev caches track each entry's dependencies, including shared files. A change unique to one entry can use HMR without updating other entry pages; a shared module change reloads the affected pages. The dev watcher includes the project directory for named entries inside it and tracks additional resolved dependencies outside it.

### Host externals and public paths

```sh
flow build src/main.ts --external react=global:React --external '@host/ui=global:Host.UI'
flow build src/main.ts --external 'host=umd:Host.API|@host/api'
flow build src/main.ts --external 'host=umd:Host["@scope/host"]|@scope/host'
flow build src/main.ts --external 'remote=module:https://cdn.example/remote.js'
flow build src/main.ts --public-path https://cdn.example/app/ --hash
```

Global externals read from `globalThis` and preserve the host object identity. Paths support dotted names and quoted bracket keys, including `Host["host-package"]`, `Host['@scope/host']` and `Host["a.b"]` (one literal key). Dots inside quoted keys stay literal; escape the matching quote or a backslash with `\`. Prefix mappings append subpaths, so `host/sub` with `host=global:Host["@scope/host"]` reads `Host["@scope/host"].sub`; a scoped suffix such as `@scope/pkg` remains one property key. CommonJS externals call the host's `require`; they are not resolved by Flow's internal module loader. UMD externals prefer host `require` and fall back to the configured global; the part after `|` is the CommonJS module ID, not a global path. Browser `module:` externals use native `import()` and are supported for dynamic `import()` only; static imports report an actionable error so that a global/CommonJS mapping can be used instead. A browser module's native default and named exports are preserved.

Public paths apply to lazy chunks, imported assets and CSS `url()` references, and generated worker URLs (`?worker&url`, `?sharedworker`). Explicit `--worker URL=FILE` output locations remain relative to `--outdir`; use a generated worker URL or construct the public URL in application code when passing a literal worker URL. Hashed chunk and asset filenames are retained. The default behavior remains relative to the current script.

### Configurable host manifests

Use `--manifest FILE` to emit a host manifest even without `--hash`:

```json
{
  "routes": { "search": "search" },
  "languages": ["en"],
  "assets": { "vendors": "vendor.js" },
  "static": { "public": "." },
  "locales": { "en": "i18n/en.json", "fr": { "file": "i18n/fr.js", "output": "i18n/fr.js" } },
  "localeDir": "locales"
}
```

Paths in the configuration file are relative to that file. `static` can also be an array of `{ "from": "...", "to": "..." }` objects. Flow copies regular files recursively, rejects symlinks and output collisions, and never copies an output directory into itself. Locale files retain their source extension (`locales/LANG.json` or `locales/LANG.js`); a locale object can set an explicit `output`. Configured locale keys are added to `languages` when absent.

The emitted `manifest.json` contains `files` (logical to emitted filenames), `routes`, `languages`, `assets`, `locales` (language to emitted path), and `static` (sorted copied file paths). Route and asset values matching a logical filename or named entry are resolved to the hashed filename when applicable. Without `--manifest` or static/locale flags, `--hash` keeps the existing flat filename manifest.

For an existing host manifest schema, use `--manifest-template FILE` instead. Flow preserves nested arrays, objects, field names and literal placeholders such as `{language}`. Replace only explicit `{{output:main.js}}` tokens with emitted filenames, and optionally pass `--manifest-replace FROM=TO` for host-specific literals. The template is validated as JSON; unknown output placeholders fail clearly.

```sh
flow build --entry search=src/search.ts --manifest host.json --hash
flow build src/main.ts --static public=. --locale en=i18n/en.json --locale-dir locales
flow build --entry main=src/main.ts --manifest-template host.json --manifest-replace STATIC_HASH=abc123 --hash
```

### Worker imports in build and dev

Import a local script with `?sharedworker` to get a constructor. Pass the worker name and options to the constructor. For a direct worker, use a literal relative script path in `new URL()`:

```js
import Coordinator from './coordinator.ts?sharedworker';
const shared = new Coordinator({ name: 'jobs' });
shared.port.postMessage('ready');

const url = new URL('./job.js', import.meta.url);
const worker = new Worker(url);
```

Flow bundles each worker separately. You do not need `--worker` for these forms. Use that flag when the application sets the URL at runtime.

Use `import url from 'maps/dist/job.mjs?worker&url'` to get the URL of a bundled worker. Pass the URL to `new Worker(url, { type: 'module' })`. Unlike `?url`, this query bundles the script and its static dependencies.

`import.meta.url` identifies the output script that contains the module. A lazy entry can export this URL and run as a worker. Keep the entry in its own chunk and guard worker code with `typeof window === 'undefined'`. The worker can use shared lazy chunks, but it cannot depend on the page bundle or use nested dynamic imports.

### Dynamic imports in build and dev

Use a string or template literal for `import()`. Both commands use the same chunk planner and loader. For example, `const panel = await import('./panel.ts')` loads `chunk-panel.js` on demand if no static import includes the panel. The entry keeps its static dependencies. Lazy modules that use the same dependency share one instance. A static-only app has one `bundle.js` and no chunk loader.

For a variable filename, use a relative path, one expression in the filename and a fixed extension. For example, ``import(`./locales/${language}.json`)`` includes the JSON files in `./locales`, not its subdirectories. Flow reports a build error if no file matches. At runtime, the promise rejects if the selected file is not in the bundle.

Use `import.meta.glob()` with a string literal or an array of string literals to get a map of lazy loaders. For example, `const languages = import.meta.glob(['/locale/*.json', '!/locale/*_old.json'])` excludes old translations. Use `await languages['/locale/fr.json']()` to load the French module. If no files match, the map is empty.

Paths that start with `/` use the entry package root, or the working directory if it contains the entry and there is no package. Paths that start with `./` or `../` use the importing file's directory. Use `*` or `?` in the filename only. Flow does not support recursive patterns or glob options.

For `require()`, use a string literal or a conditional whose branches are literal paths, as in `require(flag ? './one.json' : './two.json')`. Flow bundles every branch, but only loads the selected module. A local `require` parameter or declaration is left alone; it does not bundle a dependency.

For a bounded pattern, join fixed path fragments with one variable or use a template literal with one expression. For example, `require('dayjs/locale/' + language + '.js')` fixes the directory and extension, while ``require(`./${name}/data.json`)`` fixes the filename and allows one directory segment. The same rules apply to relative and package paths. Flow includes matching files in the same graph as other `require()` calls and reports a build error if no files match. The call loads the selected module synchronously and throws `Unlinked dependency` if the runtime value does not select a bundled file. Unbounded paths and patterns with multiple variable segments are not supported.

To let the browser resolve a URL at runtime, put one of these directives before the argument:

```js
const loadPlugin = url => import(/* @vite-ignore */ url);
const loadTheme = url => import(/* webpackIgnore: true */ url);
```

Flow leaves these `import()` calls in the output. It does not bundle the target or create a chunk for it, even for a literal URL. The browser must be able to load the URL. The directives do not apply to `require()`.

Some libraries check for a host loader before they use a browser import. For example, `typeof require === "function" ? require(url) : import(/* webpackIgnore: true */ url)` checks the host, not Flow's internal loader. Flow also leaves `require()` calls to the host in blocks guarded by a `typeof process.versions.node === "string"` test or a local flag derived from that test. An unguarded `require(url)` is still a build error.

The dev server caches transformed scripts, dependencies and source mappings. After a script edit, it checks chunk membership again. It can reuse compiled styles if the asset import order and all stylesheet inputs are unchanged. It replaces changed chunks and removes obsolete chunks and maps that it wrote during the session. If an import is missing, fix the path or create the file in the watched directory. The next successful build reloads the page.

### Modules and resolution

Flow supports ES modules, CommonJS, JSX and TSX. JSX uses the automatic React runtime by default. A file can select another automatic runtime with `/** @jsxRuntime automatic */` and `/** @jsxImportSource @fluentui/react-jsx-runtime */`; `@jsxImportSource` also implies automatic mode when no explicit runtime is present. Use `/** @jsx jsx */` with `import { jsx } from '@emotion/react'` for a classic factory, or `/** @jsxRuntime classic */` to use `React.createElement`. Classic factories receive children as separate arguments. The default classic fragment is `React.Fragment`; override it with `/** @jsxFrag Fragment */`. An explicit `@jsxRuntime` takes precedence over `@jsx`. These pragmas affect only their own file. Import JSON for data and images or fonts for their output URLs.

TSX supports generic calls after optional chaining (`list?.map?.<T>(...)`) and whitespace after `</` in closing tags (`</ StyledTitle>`).

Use `new URL('./fonts/body.woff2', import.meta.url)` to get a `URL` object. For a literal relative path to a non-script file, Flow copies the file to `assets/` and keeps the query string and fragment. The URL uses the bundle directory, including in lazy chunks.

Use `import url from './icon.svg?byUrl'` to copy the file to `assets/` and get its relative URL. Use `import text from './icon.svg?byContent'` to get its UTF-8 text without copying the file. You can import the same file both ways.

Use `import url from './news.json?url'` to get an absolute URL for the original file in `assets/`. You can pass it to `fetch()` from a lazy chunk. A separate import of `./news.json` still returns the parsed data.

Package and path resolution supports `tsconfig.json` `compilerOptions.paths` (e.g. `@/*`) and `baseUrl` (including JSONC comments, falling back to `node_modules` for unmatched bare specifiers), `package.json` wildcard subpath `exports` (including conditional wildcards, longest-prefix precedence, and rejecting `..` traversal and unexported subpaths), and `"sideEffects"` glob arrays (e.g. `["*.css", "./src/polyfill.js"]`) during `--minify` tree shaking.

The nearest `tsconfig.json` can inherit compiler options from relative or package configs through `extends`, including nested configs. If `extends` is an array, later configs take precedence; the child overrides inherited options. A child's `paths` replaces the inherited map as a whole. Without `baseUrl`, mappings are relative to the config that declared them; an effective `baseUrl` is relative to its declaring config and is used for mappings and bare imports. Missing or circular configs report an error. Dev also watches inherited configs outside the entry directory.

In `package.json`, a `browser` object can replace the package entry, internal files, or dependencies. For example, `"browser": {"./server.js": "./web.js", "util": false}` loads `web.js` instead of `server.js` and gives this package an empty module for `util`. Other packages keep their own mappings. Explicit virtual modules and TypeScript path aliases take priority.

By default, `process.env.NODE_ENV` is replaced with `"development"`. Constant branches (`if (false)`, `process.env.NODE_ENV` comparisons, constant ternaries) are folded and dead `require()` calls inside eliminated branches are not bundled or required to exist. TypeScript is transpiled without type checking. Flow erases angle assertions in expressions (including template interpolations), arrow return types, type arguments on calls or component references and declare-only class fields, while preserving JSX tags and JavaScript comparisons.

Flow erases TypeScript function and class-method overload signatures, with or without semicolons, and keeps only the implementation. Abstract class fields and method signatures are erased; concrete implementations and fields are preserved.

Flow emits runtime objects for TypeScript `enum` and `const enum` declarations. Numeric members support reverse lookup by value. String members do not. Flow removes `declare enum` and `declare const enum` declarations.

Flow emits runtime TypeScript `namespace` and legacy `module` declarations, including nested and merged namespaces and live exported bindings. It supports `import Alias = require('./module')`, `import Alias = Namespace.Member` and `export import Alias = ...`. An external assignment returns the required module itself; `export = value` assigns `module.exports`. Flow removes type-only namespaces and imports used only in types, even when a nested value binding shadows the imported name. It keeps side-effect imports such as `import './setup'`.

Flow lowers TypeScript legacy decorators on classes, fields, accessors, methods and parameters to JavaScript. Decorator factories and member expressions remain runtime calls; fields receive no descriptor, methods and accessors receive their descriptor, and class decorators can replace the class. Standard decorators are not enabled by a `tsconfig.json` flag.

### Browser environment

In `dev` and `build`, `import.meta.env.MODE` is `"development"`, `DEV` is `true` and `PROD` is `false`. With `build --minify`, `MODE` is `"production"`, `DEV` is `false` and `PROD` is `true`. In both modes, `BASE_URL` is `"/"` and `SSR` is `false`.

Use `--define 'import.meta.env.VITE_API_URL="/api"'` to add a public value or `--define 'import.meta.env.MODE="staging"'` to override a default. The last definition for each key wins. Unset values are `undefined`. Flow does not read host variables or `.env` files for these values. Do not put secrets in the bundle.

### CSS and CSS Modules

Import plain CSS for side effects, for example `import './theme.css'`. Flow inlines local `@import` rules and updates relative `url()` references. Normal imports, including styles from lazy modules, go into one stylesheet.

By default Flow copies relative CSS asset URLs to `assets/` and reports missing files. If the host copies static assets separately, select their URL prefixes instead:

```sh
flow build src/main.ts --css-url-prefix ./static/ --css-url-prefix ../shared/
flow build src/main.ts --css-url-prefix '*'
```

Prefixes match a complete path segment or its descendants: `static/` and `./static/` both match `static/hash/icon.svg` and `./static/hash/icon.svg`, but not `staticity/icon.svg`. Use `../shared/` for a distinct parent-relative prefix; `*` preserves all relative asset URLs. Matching URLs keep their original spelling, quotes, escapes, query and fragment, and do not receive `--public-path`. Flow does not copy or watch matching assets, even when a local file exists. Other relative URLs retain normal copying and missing-file errors. CSS `@import` still resolves stylesheets, and JavaScript asset imports are unchanged. The same flag applies to Sass output and `?inline` strings.

If a local stylesheet imports an external URL, Flow keeps the browser import at the start of the bundle. It combines named layers, `supports()` conditions and media queries along the import path. For example, `layer(theme)` around `layer(icons)` becomes `layer(theme.icons)`.

Flow reports an error if moving a layered import can change the order of local layers. It also rejects anonymous enclosing layers, an anonymous layer inside a named layer, and combinations that require negating a media type such as `not screen`. Two media lists can produce at most 16 pairs before Flow removes duplicates and impossible matches.

Use `import theme from '@example/ui/theme.css?inline'` to get the processed CSS as a string. Flow resolves the package export without `?inline` and does not add the string to the page stylesheet. Use this form when the application decides when to apply a theme.

Use a `.module.css` file for local class names. The default export maps the original names to scoped names. You can also import individual classes by name:

```js
import styles, { card } from './ui.module.css';
document.querySelector('#root').className = card; // Same as styles.card
```

Flow uses the CSS file path relative to the entry directory to scope each class. In a CSS Module, use `:global(.theme) .card` to keep `.theme` global and `.card` local. Each `:global()` or `:local()` accepts one selector. Do not nest these functions. IDs and keyframe names stay global. Flow does not support composition, ICSS or `@value`.

With `--sourcemap`, scoped and minified rules map back to the original CSS files. With `--hash`, the map uses the stylesheet name, for example `bundle.1234abcd.css.map`. Look up `bundle.css` and `bundle.css.map` in `manifest.json`.

For style edits that keep the same class exports, the dev server sends `cssOnly: true`. The browser replaces the stylesheet and keeps page state. If the class exports change, the server sends `cssOnly: false`. The browser reloads the page to get the new JavaScript bindings, even if the importer accepts hot updates.

### Sass

For `.scss` and `.sass` imports, install [standalone Dart Sass](https://github.com/sass/dart-sass/releases/tag/1.97.3) (tested with 1.97.3). Put `sass` on `PATH` or set `FLOW_SASS` to the executable path. No Node.js runtime is necessary. Plain CSS does not require Sass.

```sh
export FLOW_SASS=/path/to/dart-sass/sass
flow build src/main.ts --minify --sourcemap
flow dev src/main.ts
flow build src/main.scss --sass-prepend shared/variables.scss --sourcemap
flow dev src/main.ts --sass-prepend-data '$staticFolderHash: "preview";'
```

Import the file with its extension, for example `import './theme.scss'`. Use `.module.scss` or `.module.sass` for local classes. Flow starts `sass --embedded` on the first Sass import and reuses that process for the rest of the build. Dart Sass resolves relative imports, partials and built-in modules. Flow uses the Sass source map to resolve relative asset URLs and to map generated CSS back to the source files.

The prelude is available to each Sass entry (including `--css` and `?inline`) and to imported Sass modules, including modern `@use` modules and legacy `@import` files that declare `@use` or `@forward`. Use ordinary Sass declarations such as `$staticFolderHash: "abc123";`, mixins or functions. File preludes resolve their own relative imports from their directory; inline data resolves relative imports from the current Sass entry. Later prelude declarations can override earlier ones; application modules can still declare their own variables. CSS emitted by the prelude is compiled once per Sass entry. Plain CSS is unchanged. Source maps point to application files and file preludes, and use `flow:prelude-data/N` for emitted inline data; injected declarations do not shift application source lines.

For package stylesheets, use `@use '@scope/package'` for an index file or `@use '@scope/package/theme.css'` for a specific file. After relative lookup, Sass searches `node_modules` directories from the entry stylesheet up to the filesystem root, nearest first. These load paths do not process package export maps, JavaScript aliases or loader plugins.

Flow also accepts legacy package imports such as `@import '~package/dist/theme'`. Dart Sass selects the extension or partial. For relative `url()` references, Flow checks the directory of the mapped source file first. If the asset is missing there, Flow checks the directory of the Sass entry stylesheet.

The dev server also checks files that Sass loaded from `node_modules` or outside the entry directory. It does not serve those directories. If an import outside the entry directory has never resolved, save the importing file after you create the missing file.

### JavaScript hot module replacement

The dev server can refresh a mounted React DOM component when you edit its returned JSX. Put static imports first, then export only named function components or `const` arrow components. Start each component name with a capital letter. Keep imports, parameters and hook setup unchanged. React can keep hook state and existing DOM nodes if the element types and keys stay compatible.

A module with one component can also use a separate default export or `React.memo` without a custom comparison function. Flow can refresh JSX assigned to a local variable or text in a template literal after the last hook. Keep the template expressions and private helpers unchanged. Flow reuses private style definitions so the edit does not create new component types.

React refresh requires the React DOM development renderer. With `--jsx=solid`, Flow can update literal text in a mounted component without running its setup again. For example, change `<span>Ready</span>` to `<span>Done</span>`. Keep the text as the only child of a native element. Do not change the markup, props or component logic in the same edit. Flow uses Solid signals and stops tracking each instance when Solid disposes of it.

Automatic refresh does not apply to the entry script, mixed exports, classes, or changes to hook setup. For other updates, use the hot module replacement (HMR) API or let Flow reload the page. Guard the API because `import.meta.hot` is `undefined` in builds. This example keeps a counter across edits to the module:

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

`hot.accept()` lets the module accept its own replacement. An optional callback receives the new exports. To accept a direct dependency, use its import specifier, for example `hot.accept('./panel.js', next => next.render())`. An array of specifiers gives the callback an array of exports in the same order. Register cleanup with `hot.dispose(callback)`. Before replacement, Flow calls it with the persistent `hot.data` object. Use `hot.invalidate()` to reload the page.

Flow can replace one loaded script at a time, including a loaded lazy module. Its dependencies and export names must stay the same. Unless the module accepts itself or qualifies for automatic refresh, all loaded direct importers must accept it. A page update can keep workers running if their URLs and scripts stay the same. Flow reloads the page for changes to worker code, JSON files, unsupported module changes, cycles or failed updates.

Use `hot.on(event, callback)` to observe updates and `hot.off(event, callback)` to stop listening. Flow removes a module's listeners when it replaces that module. A listener does not accept an update.

`vite:beforeUpdate` runs before replacement. `vite:afterUpdate` runs after the accept callbacks finish or the new stylesheets load. Both receive `{ type: 'update', updates }`. Each item has a `type` (`js-update` or `css-update`), `path`, `acceptedPath` and `timestamp` in milliseconds. Both paths identify the changed source file relative to the watched directory, with a leading `/`. `vite:error` reports a build failure through `err.message`. `vite:beforeFullReload` runs before a page reload.

## Architecture

The `build/flow` binary runs the compiler and server without a JavaScript runtime. Only Sass inputs require an external compiler. Native tasks read scripts, analyze scopes and link independent modules in parallel. The linker keeps module evaluation order. It combines eligible acyclic ESM modules in one scope and uses wrappers for cycles, CommonJS and split bundles. It preserves live bindings and distinguishes `export default x` (a value snapshot) from `export { x as default }` (a live alias).

For fresh development and production builds, workers can follow literal `import()` paths in parallel with static imports, including builds with source maps. The linker still assigns module IDs and reports errors in depth-first order. The dev server keeps its separate incremental graph.

With `--minify`, Flow skips dynamic imports in branches that it can prove unreachable after it applies defines. For example, `if (import.meta.env.DEV) import('./debug.js')` does not require a production copy of `debug.js`. Static imports still require a valid target.

With `--minify`, Flow also removes unused export getters and pure declarations from wrapped ESM modules. Mapped minified builds do this for mixed star barrels as well. A `/*#__PURE__*/` or `/*@__PURE__*/` comment tells Flow that a call or constructor has no effects. Flow keeps the call if it cannot rule out effects when it evaluates the callee or arguments, including observable CommonJS getters reached through ESM re-exports.

Flow can omit an unused named import or re-export branch if every module in the branch is acyclic, has no observable initialization, and its package marks the file as free of side effects. Flow still resolves these imports and reports missing files. When a consumer can inspect the whole namespace, for example with `require()` or `import()`, Flow keeps all exports. A data-only table can include private string records directly if no other module or lazy entry uses them.

If a file contains only `export *` statements, compact builds can share one forwarding function in that file. Flow follows named imports through mixed `export *` and named re-exports, including nested barrels, while loading retained sources in order and keeping live bindings. It keeps competing source exports when a requested name is ambiguous or cannot be identified.

Flow keeps the code in a cycle intact. A named import from outside the cycle does not require every export of that dependency. For namespace imports, Flow can track a literal read such as `icons.Home`. It keeps the full namespace for dynamic keys, method calls and references that pass the namespace to other code.

Large groups of wrappers can share the code that creates CommonJS namespaces. Each bundle, chunk or worker contains its own helper. The helper does not cache namespace objects or change the arguments that a module receives.

The server accepts `GET` and `HEAD` with a loopback `Host`. `GET /__flow` returns `{ version, previous, error, cssOnly, rebuildMs, hot, refresh, paths, entryName }`. `refresh` tells the client to check for a mounted React component or live Solid text bindings. `paths` lists the changed files for a hot update; `entryName` identifies a named entry for a scoped HMR or CSS update and is `null` for positional or shared changes. The HTML client defaults to server-sent events (SSE) at `/__flow/events` and falls back to polling. An initial build error returns HTTP 500 with a reload client.

### Host WebSocket transport

Connect to `ws://127.0.0.1:<port>/ws` (or `wss://` when a trusted local proxy terminates TLS). Flow implements WebSocket 13, including masked client frames, ping/pong and close. It accepts an absent subprotocol, `vite-hmr`, or `flow-hmr`; if both are offered it selects `vite-hmr`. A plain `GET` or `HEAD /ws` returns `426 Upgrade Required`; an unsupported version returns `426` with `Sec-WebSocket-Version: 13`. Browser `Origin` headers, when present, must be loopback HTTP(S): `localhost`, `127.0.0.1` or `[::1]`, on any port. Native clients may omit `Origin`. The server allows up to 32 WebSocket clients separately from 32 SSE clients.

Every connection immediately receives `{"type":"connected"}` and `{"type":"custom","event":"flow:state","data":{...}}`. The custom event carries the same snapshot as `GET /__flow` and SSE, including the current build error, version, `previous`, `hot`, `refresh` and `paths`. Updates also send Vite-compatible JSON text messages:

| Message | Meaning |
| --- | --- |
| `{"type":"update","updates":[{"type":"js-update","path":"/part.ts","acceptedPath":"/part.ts","timestamp":1234}]}` | A script can use Flow's hot-update factory; `acceptedPath` identifies the changed source. `css-update` replaces styles without a page reload. |
| `{"type":"error","err":{"message":"…","stack":""}}` | The current build failed; the Flow snapshot includes the same diagnostic. |
| `{"type":"full-reload","path":"*"}` | An unsupported edit, a recovery that cannot use hot replacement, or an update without a known path. Hosts must reload the page. |
| `{"type":"custom","event":"flow:state","data":{...}}` | The authoritative Flow snapshot; a host can use it to apply Flow HMR and preserve state. |

The custom event follows the standard update/error/reload message, so hosts that only implement Vite messages can ignore it. For Flow's generated HTML client, set `globalThis.__flowDevTransport = 'websocket'` before the injected script to use this transport; it still polls `GET /__flow` while disconnected and retries `/ws` with a 1–10 second exponential backoff. SSE remains the default and continues to work independently. Reconnecting always receives the current snapshot, not missed history: if its version matches the active version, it is ignored; if `previous` does not match the active version, the client reloads. Hosts should apply the same gap rule instead of replaying a stale factory. The latest factory remains available at `/__flow/hot.js?v=<version>` while it is current.

Hosts can send a WebSocket ping frame (Flow echoes a pong) or `{"type":"ping"}` as a text frame (Flow replies `{"type":"pong"}`). Other client messages are ignored. The input limit is 64 KiB per frame and fragmented message.

## Benchmarks

Use [RealBench OSS](realbench/README.md#realbench-oss) to compare Flow and other bundlers on eight open-source apps. See the [results and limits](realbench/oss/results/README.md). RealBench checks behavior in Chrome and measures the time from an edit to a visible change. The Pigment test below measures server notifications instead.

Benchmark tooling and pinned competitor packages (`@rspack/core`, `rolldown`, `esbuild`) live in `benchmarks/` and are not required by Flow itself. Install them with `npm ci` inside `benchmarks/` before running:

```sh
node benchmarks/run.mjs --smoke   # synthetic scaling ladder, competitors only (default + minify)
node benchmarks/run.mjs --trials 2 # two measured builds per tool, graph and mode
node realbench/run.mjs --smoke    # Pigment React app, competitors only (dev + prod)
node realbench/run.mjs            # full run with the current ./build/flow -> realbench/results.json
```

The synthetic benchmark compares the native `flow` and `esbuild-cli` binaries with Node API adapters for `esbuild`, `rolldown` and `@rspack/core`. It checks the checksum and module count outside the timed step. It writes raw JavaScript and gzip sizes (level 9) to `benchmarks/results/`. Each case has one warmup. Use `--trials N` to set the measured count for all cases. Without this flag, `js-10`, `js-100`, `js-1000` and `ts-1000` use 20 default rounds and 10 minified rounds. `js-10000` uses five default rounds and three minified rounds. The tool order rotates each round.

The Pigment benchmark builds `examples/demo/main.tsx` (2 warmups + 12 rotated rounds) in both development and production `--minify` modes, verifies deterministic output hashes and interactive rendering in Chrome via Playwright outside timing, and measures warm incremental `flow dev` rebuilds (5 TSX edits + 3 CSS hot-swap edits via SSE, reporting median and p95 latency) against a temporary copy of `examples/demo`.

### Historical results for Vein v0.7.0

Vein passed the [eight configured RealBench apps](realbench/oss/results/README.md) in both build modes and on the dev server. It had the lowest median in six development builds and three production builds among comparable tools. Total production JavaScript after gzip decreased by 5.24% from the pre-release build `2d513ac`. Vein still emitted more compressed JavaScript than its comparable peers on each app.

The synthetic run used two measured trials per case. Times below show both Vein samples in milliseconds, not a tail latency estimate.

| Graph | Default | Minified | Minified JS (gzip bytes) |
| --- | ---: | ---: | ---: |
| `js-10` | 2.170 / 3.617 | 2.387 / 2.189 | 262 |
| `js-100` | 3.717 / 3.734 | 4.097 / 4.191 | 1,247 |
| `js-1000` | 13.227 / 13.396 | 19.255 / 20.001 | 11,038 |
| `js-10000` | 124.635 / 125.502 | 204.430 / 195.562 | 112,210 |
| `ts-1000` | 13.827 / 13.829 | 19.437 / 19.830 | 11,038 |

### Historical results for v0.5 and v0.6

Both historical runs used the same fixtures and default trial counts on an Apple M6 (arm64, Darwin 27.3.0) with Node 26.15.0, Chrome 159.0.8154.113 and Blood 0.0.23. Do not compare the two-trial check directly with these full runs.

| App | Mode | v0.5 median (ms) | v0.6 median (ms) | JS bytes (v0.5 / v0.6) | Gzip bytes (v0.5 / v0.6) |
| --- | --- | ---: | ---: | ---: | ---: |
| `js-10` | default | 2.152 | 2.186 | 2566 / 2566 | 376 / 376 |
| `js-100` | default | 3.536 | 3.442 | 26260 / 26260 | 1848 / 1848 |
| `js-1000` | default | 13.272 | 13.084 | 269374 / 269374 | 17369 / 17369 |
| `js-10000` | default | 125.357 | 121.962 | 2763388 / 2763388 | 176198 / 176198 |
| `ts-1000` | default | 13.264 | 13.522 | 269374 / 269374 | 17369 / 17369 |
| Pigment | default | 16.193 | 15.738 | 1290661 / 1290661 | 224420 / 224420 |
| `js-10` | `--minify` | 2.274 | 2.241 | 1416 / 1416 | 262 / 262 |
| `js-100` | `--minify` | 4.223 | 4.102 | 14089 / 14089 | 1247 / 1247 |
| `js-1000` | `--minify` | 19.247 | 19.295 | 142805 / 142805 | 11038 / 11038 |
| `js-10000` | `--minify` | 192.177 | 184.146 | 1464299 / 1464299 | 112210 / 112210 |
| `ts-1000` | `--minify` | 19.728 | 18.822 | 142805 / 142805 | 11038 / 11038 |
| Pigment | `--minify` | 24.601 | 21.647 | 234054 / 234030 | 75035 / 75029 |

The Pigment production build took 12.0% less time in the full run. It did not meet the 21 ms target. A separate comparison that alternated the two binaries over 10 measured rounds gave 22.716 ms for v0.5 and 20.974 ms for v0.6. The production stylesheet decreased from 3,624 to 2,962 bytes (1,347 to 1,209 bytes with gzip). Synthetic bundle sizes did not change. The default `ts-1000` build took 0.258 ms more than in v0.5.

For Pigment, the v0.6 dev server sent SSE notifications in 9.12 ms at p95 for five warm TSX edits and 6.93 ms at p95 for three CSS edits. A separate test added a dynamic import to the demo and changed the lazy module 101 times per mode. The p95 time from write to notification was 8.81 ms without source maps and 14.05 ms with source maps.

## Scope and limits

Flow has native [build hooks](HOOKS.md), but does not support Rspack loaders or plugins. Flow does not check TypeScript types.

The dev server watches the entry directory and its subdirectories. For additional worker, CSS, virtual module and alias paths in the working directory, it can watch their common parent directory. For aliases outside the project, Flow checks resolved page dependencies every 100 ms. It does not scan the external directory. If an external file has never resolved, save the importer after you create the file.

Page edits can use HMR if worker URLs and scripts do not change. If a shared dependency changes a worker script, Flow reloads the page. The server skips the output directory, `node_modules`, `build` and tool directories. On macOS it uses FSEvents. With an SSE client and up to 256 tracked files, it also checks file metadata every 5 ms. The SSE p95 target is below 15 ms, not a guarantee.
