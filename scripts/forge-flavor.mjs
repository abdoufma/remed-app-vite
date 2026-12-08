// Runs an Electron Forge command for one flavor, on every OS:
//   bun scripts/forge-flavor.mjs client make --platform=darwin
import { spawnSync } from 'node:child_process';

const [flavor, ...args] = process.argv.slice(2);
if (!['server', 'client'].includes(flavor) || !args.length) {
  console.error('Usage: bun scripts/forge-flavor.mjs <server|client> <forge command> [options]');
  process.exit(2);
}
const result = spawnSync('electron-forge', args, {
  stdio: 'inherit',
  shell: process.platform === 'win32',
  env: { ...process.env, REMED_FLAVOR: flavor },
});
process.exit(result.status ?? 1);
