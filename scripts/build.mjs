import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';

const local = '.tools/blood/bin/blood';
const compiler = existsSync(local) ? local : 'blood';
const version = '0.0.28';
const probe = spawnSync(compiler, ['--version'], { encoding: 'utf8' });
if (probe.error && probe.error.code !== 'ENOENT') throw probe.error;
if (probe.status !== 0 || !probe.stdout.startsWith(`blood ${version} `)) {
  const found = probe.error ? 'not found' : probe.stderr.trim() || probe.stdout.trim() || 'unknown version';
  console.error(`Expected Blood ${version} at ${compiler} (${found}). Run ./scripts/setup-blood.sh.`);
  process.exit(1);
}

mkdirSync('build', { recursive: true });
const result = spawnSync(compiler, ['build', 'main', '--release', '-o', 'build/flow'], { stdio: 'inherit' });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
