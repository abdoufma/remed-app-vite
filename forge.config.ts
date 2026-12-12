import type { ForgeConfig } from '@electron-forge/shared-types';
import { MakerSquirrel } from '@electron-forge/maker-squirrel';
import { MakerDeb } from '@electron-forge/maker-deb';
import { MakerRpm } from '@electron-forge/maker-rpm';
import { MakerDMG } from '@electron-forge/maker-dmg';
import { MakerZIP } from '@electron-forge/maker-zip';
import { VitePlugin } from '@electron-forge/plugin-vite';
import { PublisherGithub } from '@electron-forge/publisher-github';
import { FusesPlugin } from '@electron-forge/plugin-fuses';
import { FuseV1Options, FuseVersion } from '@electron/fuses';
import { resolve } from 'path';
import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import "dotenv/config";
// import { logDebug } from './src/utils';

function prepareWeb(platform: string = process.platform, arch: string = process.arch) {
  if (platform !== process.platform || arch !== process.arch) {
    throw new Error('Build on the target OS/architecture so bundled native dependencies match Electron.');
  }
  if (process.env.REMED_SKIP_WEB_BUILD !== '1') {
    const result = spawnSync('bun', ['run', 'build:web'], { cwd: __dirname, stdio: 'inherit', env: process.env });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error('Building remed_web failed.');
  }
  const manifest = JSON.parse(readFileSync(resolve(__dirname, '.web-build/build.json'), 'utf8'));
  if (manifest.platform !== platform || manifest.arch !== arch) throw new Error('Web native dependencies target a different platform. Run bun run build:web.');
  for (const resource of [ '.web-build/backend/dist/app.cjs', '.web-build/backend/dist/docx-javascript-worker.cjs']) {
    if (!existsSync(resolve(__dirname, resource))) throw new Error(`Required app resource is missing: ${resource}`);
  }
}

// Two applications from one code base: REMED_FLAVOR=client builds the thin
// workstation app, anything else builds REMED Serveur (backend + database).
const isClient = process.env.REMED_FLAVOR === 'client';
const flavor = isClient ? {
  name: 'REMED',
  executableName: 'remed',
  appBundleId: 'dz.devlog.remed.client',
  icon: 'assets/client/logo',
  squirrelName: 'RemedClient',
  extraResource: ['client-ui'],
  publishRepo: process.env.REMED_CLIENT_UPDATE_REPO || 'abdoufma/remed-client',
} : {
  name: 'REMED Serveur',
  executableName: 'remed-serveur',
  appBundleId: 'dz.devlog.remed.server',
  icon: 'assets/logo',
  // Keeps the Squirrel id of existing installations so they update in place.
  squirrelName: 'Remed',
  extraResource: ['progress.html', '.web-build/backend', '.web-build/frontend', ...(process.env.DB_TYPE === 'sqlite' || process.env.REMED_DEFAULT_DB_TYPE === 'sqlite' ? ['data', 'bin'] : [])],
  publishRepo: process.env.REMED_SERVER_UPDATE_REPO || 'abdoufma/remed-app-vite',
};
const [publishOwner, publishName] = flavor.publishRepo.split('/');

const signMode = process.env.REMED_SIGN;
const macSigning = signMode === 'adhoc' || signMode === '1'
  ? {
      identity: signMode === 'adhoc' ? '-' : process.env.APPLE_IDENTITY,
      identityValidation: signMode !== 'adhoc',
      optionsForFile: () => ({ hardenedRuntime: true, entitlements: 'build/entitlements.mac.plist' }),
    }
  : null;
// Notarization (Apple ID + app-specific password + team) only with a real identity.
const macNotarize = signMode === '1' && process.env.REMED_NOTARIZE === '1' && process.env.APPLE_ID && process.env.APPLE_APP_SPECIFIC_PASSWORD && process.env.APPLE_TEAM_ID
  ? { appleId: process.env.APPLE_ID, appleIdPassword: process.env.APPLE_APP_SPECIFIC_PASSWORD, teamId: process.env.APPLE_TEAM_ID }
  : undefined;
const localNetwork = {
  NSLocalNetworkUsageDescription: isClient
    ? 'REMED recherche le serveur REMED du cabinet sur le réseau local.'
    : 'REMED Serveur se rend accessible aux postes du cabinet sur le réseau local.',
  NSBonjourServices: ['_remed._tcp'],
};

export default {
  outDir: isClient ? 'out/client' : 'out',
  packagerConfig: {
    // rcedit (icons of the Windows installer) cannot open paths with accents:
    // ASCII folder names on Windows, the accented name in the version metadata.
    name: process.platform === 'win32' ? flavor.name.normalize('NFD').replace(/[\u0300-\u036f]/g, '') : flavor.name,
    win32metadata: { ProductName: flavor.name, FileDescription: flavor.name, CompanyName: 'SARL DEVLOG' },
    executableName: flavor.executableName,
    appBundleId: flavor.appBundleId,
    icon: flavor.icon,
    asar: true,
    extendInfo: {
      NSCameraUsageDescription: 'REMED utilise la caméra pour scanner des codes et photographier les patients.',
      NSMicrophoneUsageDescription: 'REMED utilise le microphone pour la dictée, le Voice Chat et les enregistrements audio.',
      ...localNetwork,
    },
    extraResource: [...flavor.extraResource, 'assets/tray'],
    // Offline builds: use an Electron zip already downloaded (e.g. ~/Library/Caches/electron/<hash>).
    ...(process.env.REMED_ELECTRON_ZIP_DIR ? { electronZipDir: process.env.REMED_ELECTRON_ZIP_DIR } : {}),
    // macOS signing is opt-in so unsigned local builds keep working:
    //   REMED_SIGN=1      Developer ID (APPLE_IDENTITY must be in the keychain)
    //   REMED_SIGN=adhoc  ad-hoc signature with the same hardened runtime, to test entitlements
    ...(macSigning ? { osxSign: macSigning } : {}),
    ...(macNotarize ? { osxNotarize: macNotarize } : {}),
  },
  hooks: {
    async preStart() { if (!isClient) prepareWeb(); },
    async prePackage(_config, platform, arch) { if (!isClient) prepareWeb(platform, arch); },
  },
  makers: [
    new MakerSquirrel({ name: flavor.squirrelName, title: flavor.name, authors: "SARL DEVLOG", setupIcon: `${flavor.icon}.ico`, ...(isClient ? {} : { iconUrl: "https://raw.githubusercontent.com/abdoufma/remed-app-vite/refs/heads/with-workers/assets/logo.ico" }) }),
    new MakerZIP({}, ['darwin']),
    new MakerDMG({ format: 'ULFO', name: isClient ? 'REMED' : 'REMED Serveur', icon: `${flavor.icon}.icns` }),
    new MakerDeb({ options: { name: flavor.executableName, productName: flavor.name, icon: `${flavor.icon}.png` } }),
    new MakerRpm({ options: { name: flavor.executableName, productName: flavor.name, icon: `${flavor.icon}.png` } }),
  ],
  publishers: [
    new PublisherGithub({
      repository: {
        owner: publishOwner,
        name: publishName,
      },
      prerelease: false,
      draft: false,
    }),
  ],
  plugins: [
    new VitePlugin({
      build: [
        {
          // `entry` is just an alias for `build.lib.entry` in the corresponding file of `config`.
          // Both entries are named main.ts so the bundle is .vite/build/main.js either way.
          entry: isClient ? 'src/client/main.ts' : 'src/main.ts',
          config: 'vite.main.config.ts',
          target: 'main',
        },
        {
          entry: 'src/preload.ts',
          config: 'vite.preload.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/app-preload.ts',
          config: 'vite.preload.config.ts',
          target: 'preload',
        },
      ],
      renderer: [
        {
          name: 'main_window',
          config: 'vite.renderer.config.ts',
        },
      ],
    }),
    // Fuses are used to enable/disable various Electron functionality at package time, before code signing the application
    new FusesPlugin({
      version: FuseVersion.V1,
      [FuseV1Options.RunAsNode]: false,
      [FuseV1Options.EnableCookieEncryption]: true,
      [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
      [FuseV1Options.EnableNodeCliInspectArguments]: false,
      [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
      [FuseV1Options.OnlyLoadAppFromAsar]: true,
    }),
  ],
} as ForgeConfig;
