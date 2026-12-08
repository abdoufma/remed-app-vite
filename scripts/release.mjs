// Publishes one release with two flavors of the same version:
//   - full installers (Setup.exe / .dmg) that carry the seed database, for new installs
//   - lean update packages (.nupkg + RELEASES) without it, for existing installs
//
//   node scripts/release.mjs
//
// Needs the GitHub CLI (gh) logged in, and GITHUB_TOKEN for electron-forge publish.
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Electron Packager 18 stops silently while unzipping Electron on Node 24 (exit 0, no
// output). Packaging works on Node 22: `fnm use 22` first.
if (Number(process.versions.node.split('.')[0]) >= 24) {
  throw new Error(`Node ${process.versions.node}: packaging fails silently on Node 24+. Switch to Node 22 (fnm use 22).`);
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repo = 'abdoufma/remed-app-vite';
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const tag = `v${version}`;
const fullDir = join(root, '.packaging', 'full-installers');

function run(command, args, env = {}) {
  console.log(`\n> ${command} ${args.join(' ')}`);
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit', shell: process.platform === 'win32', env: { ...process.env, ...env } });
  if (result.status !== 0) throw new Error(`${command} ${args[0]} failed (${result.status ?? result.error})`);
}

function findInstallers(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return findInstallers(path);
    return /Setup\.exe$|\.dmg$/i.test(name) ? [path] : [];
  });
}

// 0. The release is built from HEAD: tag it and push the tag, so GitHub attaches the
// release to this commit instead of creating the tag on the default branch.
const git = (...args) => spawnSync('git', args, { cwd: root, encoding: 'utf8' });
if (git('status', '--porcelain', '--untracked-files=no').stdout.trim()) {
  throw new Error('Commit or stash your changes first: the release must match a commit.');
}
const head = git('rev-parse', 'HEAD').stdout.trim();
const tagged = git('rev-parse', '-q', '--verify', `refs/tags/${tag}^{commit}`).stdout.trim();
if (tagged && tagged !== head) throw new Error(`Tag ${tag} already points to ${tagged.slice(0, 7)}, not HEAD. Bump the version in package.json.`);
if (!tagged) run('git', ['tag', tag]);
run('git', ['push', 'origin', tag]);

// 1. Full build: keep its installers aside.
rmSync(join(root, 'out', 'make'), { recursive: true, force: true });
run('npx', ['electron-forge', 'make']);
const installers = findInstallers(join(root, 'out', 'make'));
if (!installers.length) throw new Error('The full build produced no installer.');
rmSync(fullDir, { recursive: true, force: true });
mkdirSync(fullDir, { recursive: true });
// GitHub replaces spaces in asset names with dots; use the same name so --clobber replaces the lean installer.
const full = installers.map(path => {
  const target = join(fullDir, basename(path).replace(/ /g, '.'));
  copyFileSync(path, target);
  return target;
});

// 2. Lean build, published as a draft (update packages + lean installers).
// Forge needs GITHUB_TOKEN; without one in the environment, reuse the gh login
// (an environment value also takes precedence over a stale one in .env).
const githubToken = process.env.GITHUB_TOKEN || spawnSync('gh', ['auth', 'token'], { encoding: 'utf8', shell: process.platform === 'win32' }).stdout?.trim();
if (!githubToken) throw new Error('Set GITHUB_TOKEN or log in with `gh auth login`.');
rmSync(join(root, 'out', 'make'), { recursive: true, force: true });
run('npx', ['electron-forge', 'publish'], { REMED_LEAN: '1', GITHUB_TOKEN: githubToken });

// 3. Replace the installers with the full ones, then publish the release.
run('gh', ['release', 'upload', tag, ...full, '--clobber', '--repo', repo]);
run('gh', ['release', 'edit', tag, '--draft=false', '--repo', repo]);
console.log(`\nReleased ${tag}: full installers for new installs, lean packages for updates.`);
