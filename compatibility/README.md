# Browser compatibility tests

Use Node.js 26, Google Chrome and Blood 0.0.26. Run these commands from the
repository root. If Blood is not on `PATH` or in `.tools/blood/bin`, run
`./scripts/setup-blood.sh` first.

```sh
npm run build
npm ci --prefix compatibility
npm test --prefix compatibility
```

The tests use the local `build/flow` binary. Rebuild it after compiler changes.
The compatibility lockfile pins Playwright and the app packages. The native
CLI and dev server run with an empty `PATH` and do not need these test tools.

Each app and the import test run in a new Chrome context for each mode: default build,
`--minify` and `flow dev --port 0`. For builds, Playwright serves only the
generated files from memory. For dev, it connects to the local Flow server.
No app needs an external service.

| Fixture | Browser checks |
| --- | --- |
| `board` | Open a React Router 7 task route, load its chunk once, update Zustand state and use browser history. |
| `booking` | Reject invalid entries with Zod, trim the name, convert the seat count and check both CommonJS price calculations. |
| `catalog` | Open a Radix Dialog portal, dismiss it with a click outside or Escape, check focus and change the schedule. |
| `imports` | Load local Blob and data URLs with native `import()` and check the result without a Flow chunk. |
| `solid` | Use `--jsx=solid` to update an input, reactive props, a list and an SVG circle. Reset the input and check focus. |

The board requires Flow to transform `import.meta.hot` in React Router.
The import test checks `/* @vite-ignore */` and `/* webpackIgnore: true */`
immediately before the import argument. These comments leave the import to
the browser. Flow does not bundle the targets. The same test checks that
`import.meta.hot.accept` is available in dev and `import.meta.hot` is
undefined in builds. For bundled targets, see [dynamic imports in build and dev](../README.md#dynamic-imports-in-build-and-dev).

The test name identifies the app and mode. A build failure, browser error,
unexpected request or failed interaction fails the test. To repeat one case:

```sh
node --test --test-name-pattern='catalog / minified' compatibility/browser.test.mjs
```
