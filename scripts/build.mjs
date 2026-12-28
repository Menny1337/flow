import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';

const local = '.tools/blood/bin/blood';
const compiler = existsSync(local) ? local : 'blood';
mkdirSync('build', { recursive: true });
const result = spawnSync(compiler, ['build', 'main', '--release', '-o', 'build/vein'], { stdio: 'inherit' });

if (result.error?.code === 'ENOENT') {
  console.error('Blood compiler missing. Install Blood 0.0.25 on PATH or run scripts/setup-blood.sh.');
} else if (result.error) {
  throw result.error;
}
process.exitCode = result.status ?? 1;
