// Generates the turquoise REMED Client icon set and the tray icons from the
// classic logo (assets/logo.png: white glyph on blue #00A6FC).
//   bun scripts/make-icons.mjs        (macOS: iconutil builds the .icns)
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const web = resolve(process.env.REMED_WEB_DIR || join(root, '../remed_web'));
const sharp = createRequire(join(web, 'backend/package.json'))('sharp');

const SOURCE = join(root, 'assets/logo.png');
const BLUE = [0, 166, 252];
const TURQUOISE = [14, 184, 170]; // #0EB8AA

async function recolor(target) {
  const { data, info } = await sharp(SOURCE).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  for (let i = 0; i < data.length; i += 4) {
    // Each pixel mixes white and blue; the red channel gives the blue share.
    const share = Math.min(1, Math.max(0, 1 - data[i] / 255));
    for (let c = 0; c < 3; c++) data[i + c] = Math.round(255 * (1 - share) + target[c] * share);
  }
  return sharp(data, { raw: info }).png().toBuffer();
}

const resize = (buffer, size) => sharp(buffer).resize(size, size, { kernel: 'lanczos3' }).png().toBuffer();

/** ICO with PNG-compressed entries (supported since Windows Vista). */
async function ico(buffer, sizes) {
  const images = await Promise.all(sizes.map(size => resize(buffer, size)));
  const header = Buffer.alloc(6 + 16 * images.length);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  let offset = header.length;
  images.forEach((image, index) => {
    const entry = 6 + index * 16;
    header.writeUInt8(sizes[index] >= 256 ? 0 : sizes[index], entry);
    header.writeUInt8(sizes[index] >= 256 ? 0 : sizes[index], entry + 1);
    header.writeUInt16LE(1, entry + 4);
    header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(image.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += image.length;
  });
  return Buffer.concat([header, ...images]);
}

async function icns(buffer, output) {
  if (process.platform !== 'darwin') return console.warn('Skipping .icns (needs macOS iconutil)');
  const dir = mkdtempSync(join(tmpdir(), 'remed-icons-'));
  const iconset = join(dir, 'logo.iconset');
  mkdirSync(iconset);
  for (const size of [16, 32, 128, 256, 512]) {
    writeFileSync(join(iconset, `icon_${size}x${size}.png`), await resize(buffer, size));
    if (size < 512) writeFileSync(join(iconset, `icon_${size}x${size}@2x.png`), await resize(buffer, size * 2));
  }
  const result = spawnSync('iconutil', ['-c', 'icns', iconset, '-o', output], { stdio: 'inherit' });
  rmSync(dir, { recursive: true, force: true });
  if (result.status !== 0) throw new Error('iconutil failed');
}

const classic = await sharp(SOURCE).png().toBuffer();
const turquoise = await recolor(TURQUOISE);

mkdirSync(join(root, 'assets/client'), { recursive: true });
writeFileSync(join(root, 'assets/client/logo.png'), turquoise);
writeFileSync(join(root, 'assets/client/logo.ico'), await ico(turquoise, [16, 24, 32, 48, 64, 128, 256]));
await icns(turquoise, join(root, 'assets/client/logo.icns'));

mkdirSync(join(root, 'assets/tray'), { recursive: true });
writeFileSync(join(root, 'assets/tray/server.png'), await resize(classic, 16));
writeFileSync(join(root, 'assets/tray/server@2x.png'), await resize(classic, 32));
writeFileSync(join(root, 'assets/tray/server.ico'), await ico(classic, [16, 24, 32]));

writeFileSync(join(root, 'client-ui/logo.png'), await resize(turquoise, 96));
console.log('Icons written to assets/client, assets/tray and client-ui/logo.png');
