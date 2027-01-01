# Flow build hooks

Flow can run external, native or interpreted executables as build plugins. The CLI itself does not require Node.js. Use `--plugin PATH` (or `--plugin=PATH`) in `build` or `dev`; repeat it to register plugins in order:

```sh
flow build src/main.ts --plugin ./tools/flow-plugin.py --sourcemap
flow dev src/main.ts --plugin ./tools/flow-plugin.py
```

The plugin must be executable. It runs once per hook invocation, with the project working directory and the CLI's environment. Flow writes one UTF-8 JSON request followed by a newline to stdin and reads stdout as one JSON response. Return `null`, `{}`, or no output when a hook does not handle a request. A nonzero exit, `{ "error": "message" }`, invalid response, or 30-second timeout fails the build; stderr is included in the diagnostic. Keep stdout reserved for the response. Plugins do not share a process: use project files for state and return `watchFiles` to invalidate dev when they change.

## Request and response

Every request includes `version: 1`, `hook` (also `event`), `command` (`build` or `dev`), `mode` (`production` when minifying, otherwise `development`), `root` (the absolute project working directory) and `outdir` (the absolute output directory). When an entry is known, `entryFile` is its absolute resolved source and `entry` is its legacy input: the resolved path for an ordinary positional site build/dev, or the original file value for an explicit named entry. Explicit named entries also include `entryName`. These fields are available in `resolve`, `load`, `transform` and per-entry `emit`; `id` still identifies the module or specifier for the other hooks.

| Hook | Additional request fields | Response |
| --- | --- | --- |
| `resolve` | `specifier` (also `id`), `importer`, `kind` (`import` or `require`) | `{ "id": "virtual:generated" }`, `{ "id": "./src/generated.ts" }`, or `null`. A virtual ID may include `resolveDir` to resolve its relative imports from a project-relative or absolute directory; the default is the importing module's directory. |
| `load` | `id`, `kind` (`js`, `json`, `css` or `asset`), `resolveDir` when known | `{ "code": "export default 1;" }`. The first plugin returning code handles a module; otherwise Flow reads real files normally. Virtual modules require a loader. Use `kind: "js"` or `"json"` for a generated module when needed; virtual IDs ending in `.json` are recognized automatically. |
| `transform` | `id`, `kind`, `code`, `metadata` | `{ "code": "..." }`, optionally with `map` and `metadata`. All plugins run in order; each receives the preceding plugin's code and metadata. Returning no code leaves the source unchanged. |
| `emit` | `entry`, `outputs` (logical to actual output filenames), `metadata` (object keyed by module ID); named invocations also include `entries` and per-entry requests include `entryOutputs` | `{ "outputs": [{ "path": "generated/info.txt", "content": "ready" }] }`. Called after the regular outputs have been written. |

The `load` and `transform` hooks also accept a JSON string as shorthand for `code`. `resolve` accepts `path` as an alias for `id`. Explicit `--virtual` and `--alias` options keep precedence over plugin resolution. For arbitrary bare imports, a plugin can return a real path or a `virtual:` ID; it must not claim every import when it only handles a subset.

Any response may include `watchFiles: ["config.json"]` (also `watch`). Paths are relative to `root` unless absolute. Dev checks these files, including missing files, directories and paths outside the entry directory; changes invalidate the plugin graph and reload the page. A filesystem plugin path and copied output source are watched automatically. If you use a bare command on `PATH`, use an explicit filesystem path when you need automatic watching of the executable.

`metadata` (also `meta`) must be a JSON object. Fields from successive transforms are merged; later fields replace earlier ones. The `emit` hook receives metadata for each module that returned it. To inject imports or package metadata into application code, return the changed source from `transform`; Flow links imports it adds normally. Plugins do not have to edit application files.

`map` is an optional Source Map v3 object or a JSON-encoded object. It maps the returned `code` back to the input `code` and can have only one source. Include a one-field segment for generated columns when needed. Without `map`, Flow preserves unchanged substrings (including prepended imports) and aligns matching tokens when source changes. With `--sourcemap`, Flow emits the original application source in `sourcesContent` and maps transformed tokens back to it. Generated modules use their virtual ID and generated code as the source unless a loader supplies a map.

## Output emission

Any hook can return `outputs` (also `emit`):

```json
{
  "outputs": [
    { "path": "generated/info.txt", "content": "ready" },
    { "path": "static/logo.svg", "file": "public/logo.svg" }
  ]
}
```

`path` is relative to `outdir`. Empty paths, absolute paths, traversal, backslashes and symlinked output directories are rejected. Specify exactly one of UTF-8 `content` or a binary `file` to copy. The source `file` is relative to `root` unless absolute; it is automatically watched in dev. Plugin outputs are written after Flow's normal outputs. They can overwrite ordinary output names, so avoid collisions unless intentional. `--hash` still preserves the ordinary filename manifest; a plugin can inspect the actual output names in the `emit` request.

For a named invocation, `entries` is an ordered list of `{ "name": "main", "file": "/project/src/main.ts", "entry": "src/main.ts", "outputs": { "main.js": "main.12345678.js" } }`; `entryName` and `entryFile` are aliases for `name` and `file` in each item. The list includes all configured entries. A single named entry receives one `emit` with its name and file. A multi-entry invocation receives one scoped `emit` per entry, followed by one aggregate `emit`: the aggregate has `entry: ""`, no `entryName` or `entryFile`, and global `outputs`; each scoped request has `entryName`, `entryFile`, `entry` and its own `outputs`/`entryOutputs`. The aggregate also includes the complete `entries` output mapping. Plugins that return a single global artifact should use the aggregate request for multi-entry invocations and the ordinary `emit` for single-entry invocations.

In builds, global `outputs` also maps each [content-hashed copy destination](README.md#host-manifests) to its emitted path, for example `"vendor/lib.[contenthash].js": "vendor/lib.12345678.js"`. These copies belong to the whole build, not an individual entry.

## Example

This plugin generates a virtual localization module from a project file and injects a host import. It needs Python, but Flow itself remains a native executable.

```python
#!/usr/bin/env python3
import json
from pathlib import Path
import sys

request = json.load(sys.stdin)
root = Path(request["root"])
hook = request["hook"]
response = None

if hook == "resolve" and request["specifier"] == "virtual:locale":
    response = {"id": "virtual:locale", "watchFiles": ["locale.json"]}
elif hook == "load" and request["id"] == "virtual:locale":
    data = json.loads((root / "locale.json").read_text())
    response = {"code": "export default " + json.dumps(data) + ";",
                "watchFiles": ["locale.json"]}
elif hook == "transform" and request["id"].endswith("/src/main.ts"):
    response = {"code": 'import "host/bootstrap";\n' + request["code"],
                "metadata": {"package": "host"}}

print(json.dumps(response))
```
