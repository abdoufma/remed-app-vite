// Builds a DMG and a ZIP from an already packaged app with macOS's own tools
// (hdiutil, ditto), for machines where Forge's DMG maker cannot load its native
// module (no Xcode command line tools).
//   bun scripts/make-dmg.mjs server|client
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const flavor = process.argv[2] === 'client' ? 'client' : 'server';
const name = flavor === 'client' ? 'REMED' : 'REMED Serveur';
const fileName = flavor === 'client' ? 'REMED' : 'REMED-Serveur';
const outDir = join(root, flavor === 'client' ? 'out/client' : 'out');
const app = join(outDir, `${name}-darwin-${process.arch}`, `${name}.app`);
const version = execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleShortVersionString', join(app, 'Contents/Info.plist')]).toString().trim();
const target = join(outDir, 'make');
mkdirSync(target, { recursive: true });

const stage = mkdtempSync(join(tmpdir(), 'remed-dmg-'));
try {
  execFileSync('ditto', [app, join(stage, `${name}.app`)]);
  symlinkSync('/Applications', join(stage, 'Applications'));
  const dmg = join(target, `${fileName}-${version}-${process.arch}.dmg`);
  rmSync(dmg, { force: true });
  execFileSync('hdiutil', ['create', '-volname', name, '-srcfolder', stage, '-ov', '-format', 'ULFO', dmg], { stdio: 'inherit' });
  // With a Developer ID (REMED_SIGN=1), the disk image is signed too; notarize it afterwards.
  if (process.env.REMED_SIGN === '1' && process.env.APPLE_IDENTITY) {
    execFileSync('codesign', ['--sign', process.env.APPLE_IDENTITY, '--timestamp', dmg], { stdio: 'inherit' });
  }
  const zip = join(target, `${fileName}-darwin-${process.arch}-${version}.zip`);
  rmSync(zip, { force: true });
  execFileSync('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', app, zip]);
  console.log(`${dmg}\n${zip}`);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
