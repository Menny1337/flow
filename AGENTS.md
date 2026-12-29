# Flow

For Blood work, read the [Blood skill](.github/skills/blood/SKILL.md). Flow is a native browser bundler. Keep the CLI and the local dev server independent of Node.js at runtime.

Run commands from the repository root. Use `.tools/blood/bin/blood --version` to check for Blood 0.0.26. If the local compiler is missing or out of date, run `./scripts/setup-blood.sh`. It installs Blood in this checkout only.

- During edits, run `.tools/blood/bin/blood test`. Use `-k 'test name'` to select tests.
- Before you finish, run `.tools/blood/bin/blood check` and `.tools/blood/bin/blood lint`. Compare lint findings with the baseline.
- To build the native CLI, run `mkdir -p build` and `.tools/blood/bin/blood build main --release -o build/flow`. `npm run build` runs the same build.
- For the JavaScript tests, use Node.js 26. Run `npm ci` on a fresh checkout, then `npm test`. This rebuilds the CLI and runs `tests/` and `verification/`. It does not run the Blood tests.

For each batch of changes you push to GitHub, update the Flow version once, not on every commit. Keep the CLI, package and lockfile versions in sync. Create an annotated `vX.Y.Z` tag on the release commit and push it with the batch.
