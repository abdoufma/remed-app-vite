import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const web = resolve(process.env.REMED_WEB_DIR || join(root, '../remed_web'));
const backend = join(web, 'backend');
const frontend = join(web, 'frontend');
const stage = join(root, '.web-build');
// embedded-postgres is no longer a backend dependency: REMED Serveur ships it from this project.
const external = ['pg', 'libsql', 'sharp', '@resvg/resvg-js', '@jitl/quickjs-singlefile-mjs-release-sync'];

function run(args, cwd, env = {}) {
  const result = spawnSync('bun', args, { cwd, env: { ...process.env, ...env }, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`bun ${args.join(' ')} failed (${result.status})`);
}

// Copy the installed dependency closure, including native optional packages.
// Preserve conflicting versions in nested node_modules, without shipping dev deps.
const copied = new Map();
function copyDependency(name, sourceParent, destinationParent, optional = false) {
  const req = createRequire(join(sourceParent, 'package.json'));
  const packageFile = req.resolve.paths(name)?.map(base => join(base, name, 'package.json')).find(existsSync);
  if (!packageFile) {
    if (optional) return;
    throw new Error(`Missing ${name} in ${sourceParent}; run bun install in remed_web/backend.`);
  }
  const source = realpathSync(dirname(packageFile));
  const pkg = JSON.parse(readFileSync(packageFile, 'utf8'));
  let destination = join(stage, 'backend/node_modules', name);
  if (copied.has(destination) && copied.get(destination) !== source) {
    destination = join(destinationParent, 'node_modules', name);
  }
  if (copied.get(destination) === source) return;
  copied.set(destination, source);
  cpSync(source, destination, {
    recursive: true,
    dereference: true,
    filter: path => path === source || !['node_modules', '.git'].includes(path.slice(source.length + 1).split('/')[0]),
  });
  for (const dependency of Object.keys(pkg.dependencies || {})) {
    copyDependency(dependency, source, destination, dependency in (pkg.optionalDependencies || {}));
  }
  for (const dependency of Object.keys(pkg.optionalDependencies || {})) {
    copyDependency(dependency, source, destination, true);
  }
}

if (!existsSync(join(backend, 'node_modules')) || !existsSync(join(frontend, 'node_modules'))) {
  throw new Error(`Install dependencies with bun install in ${backend} and ${frontend} first.`);
}
const reuseFrontend=process.env.REMED_REUSE_FRONTEND_BUILD==='1';
// An existing static export (e.g. frontend/out6) can be staged instead of rebuilding Next.
const exportDir=process.env.REMED_FRONTEND_EXPORT_DIR ? resolve(process.env.REMED_FRONTEND_EXPORT_DIR) : null;
if(reuseFrontend){
 const previous=JSON.parse(readFileSync(join(stage,'build.json'),'utf8'));
 if(previous.platform!==process.platform || previous.arch!==process.arch || !existsSync(join(stage,'frontend')))throw Error('No matching frontend build to reuse');
 rmSync(join(stage,'backend'),{recursive:true,force:true});
}else rmSync(stage, { recursive: true, force: true });
mkdirSync(join(stage, 'backend/dist'), { recursive: true });
// config.js is an ignored, installation-specific file in remed_web. Overlay
// desktop runtime settings in the bundle without requiring edits to that file.
const configPath = join(backend, 'config.js');
const desktopConfig = {
  name: 'desktop-runtime-config',
  setup(build) {
    // A distinct path: Bun merges modules that share one, which dropped the original config.
    build.onResolve({ filter: /^remed-original-config$/ }, () => ({ path: `${configPath}.original`, namespace: 'remed-original' }));
    build.onLoad({ filter: /.*/, namespace: 'remed-original' }, () => ({ contents: readFileSync(configPath, 'utf8'), loader: 'js', resolveDir: backend }));
    build.onLoad({ filter: /[/\\]config\.js$/, namespace: 'file' }, args => {
      if (args.path !== configPath) return;
      return { loader: 'js', contents: `
        import original from 'remed-original-config';
        export default {
          ...original,
          DB_TYPE: process.env.DB_TYPE || 'postgresql',
          PORT: Number(process.env.PORT || original.PORT),
          BASE_URL: process.env.BASE_URL || original.BASE_URL,
          BACKEND_BASE_URL: process.env.BACKEND_BASE_URL || original.BACKEND_BASE_URL,
          SQLITE_DB_BACKUPS_DIR: process.env.SQLITE_DB_BACKUPS_DIR || original.SQLITE_DB_BACKUPS_DIR,
        };
      ` };
    });
  },
};
for (const [entry, name] of [['app.ts', 'app.cjs'], ['api/ai/docxEditor/javascript-worker.ts', 'docx-javascript-worker.cjs']]) {
  const result = await Bun.build({
    entrypoints: [join(backend, entry)], target: 'node', format: 'cjs',
    // import.meta.url must name the bundle at run time, not this build machine's
    // source file (Bun bakes the latter in, which broke Windows startup).
    define: { 'import.meta.dirname': '__dirname', 'import.meta.url': '__remedImportMetaUrl' },
    banner: 'var __remedImportMetaUrl = require("node:url").pathToFileURL(__filename).href;',
    external,
    outdir: join(stage, 'backend/dist'), naming: name, plugins: [desktopConfig],
  });
  if (!result.success) throw new AggregateError(result.logs, `Failed to build ${entry}`);
  console.log(`Built ${name}`);
}
for (const dependency of external) copyDependency(dependency, backend, join(stage, 'backend'));
// REMED Serveur starts its own PostgreSQL (src/server/postgres.ts); binaries must stay outside app.asar.
copyDependency('embedded-postgres', root, join(stage, 'backend'));

// Public application assets only: local uploads and credentials are runtime data.
const publicDir = join(backend, 'public');
cpSync(publicDir, join(stage, 'backend/public'), {
  recursive: true,
  // Runtime data (uploads, DICOM files, the theme asset cache, the sync date) and
  // test fixtures stay out: an installer must not carry this machine's data.
  filter: path => path === publicDir || !['uploads', 'dicoms', '.remed-theme-assets', 'dicom-test-data', 'db_sync_date.txt', '.DS_Store'].includes(path.slice(publicDir.length + 1).split(/[\\/]/)[0]),
});
writeFileSync(join(stage, 'backend/package.json'), JSON.stringify({ private: true, type: 'commonjs' }));
cpSync(join(root, 'scripts/runtime-check.cjs'), join(stage, 'backend/runtime-check.cjs'));

// Use a separate Next output so a running web dev server keeps its own cache.
const distDir = '.electron-out';
if(exportDir){
  if (!existsSync(join(exportDir, 'login.html')) && !existsSync(join(exportDir, 'login/index.html'))) throw new Error(`No Next static export in ${exportDir}`);
  // Skip the dev server's output that Next keeps inside the export directory.
  cpSync(exportDir, join(stage, 'frontend'), { recursive: true, filter: path => path === exportDir || path.slice(exportDir.length + 1).split('/')[0] !== 'dev' });
}else if(!reuseFrontend){
run(['run', 'build'], frontend, {
  NODE_ENV: 'production',
  NODE_OPTIONS: process.env.NODE_OPTIONS || '--max-old-space-size=3072',
  RAYON_NUM_THREADS: process.env.RAYON_NUM_THREADS || '2',
  CIRCLE_NODE_TOTAL: process.env.CIRCLE_NODE_TOTAL || '2',
  REMED_NEXT_DIST_DIR: distDir,
  BACKEND_BASE_URL: 'http://127.0.0.1:3137',
  BASE_URL: 'http://127.0.0.1:3137',
  NEXT_PUBLIC_BACKEND_BASE_URL: 'http://127.0.0.1:3137',
  NEXT_PUBLIC_BASE_URL: 'http://127.0.0.1:3137',
});
const exported = join(frontend, distDir);
if (!existsSync(join(exported, 'login.html')) && !existsSync(join(exported, 'login/index.html'))) {
  throw new Error(`Next static export missing from ${exported}`);
}
cpSync(exported, join(stage, 'frontend'), { recursive: true });
}
writeFileSync(join(stage, 'build.json'), JSON.stringify({ platform: process.platform, arch: process.arch, builtAt: new Date().toISOString() }, null, 2));
console.log(`Web resources ready in ${stage}`);
