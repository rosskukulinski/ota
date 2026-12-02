// public/favicon.svg is the source of truth: run `npm run icons` after editing it,
// and commit the generated files.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const publicDir = fileURLToPath(new URL('../public/', import.meta.url));
const assetsDir = fileURLToPath(new URL('../assets/', import.meta.url));
const source = await readFile(`${publicDir}/favicon.svg`, 'utf8');
await mkdir(`${publicDir}/icons`, { recursive: true });
await mkdir(assetsDir, { recursive: true });

const background = source.match(/<rect [^>]*fill="(#[0-9a-f]{6})"/i)?.[1];
if (!background || !source.includes('rx="8"')) {
  throw new Error('favicon.svg must start with its rounded rect (rx="8") and hex fill');
}
const artwork = source.replace(/^<svg[^>]*>/, '').replace(/<\/svg>\s*$/, '');

// Square corners for platforms that apply their own mask (Apple touch icons).
const fullBleed = source.replace('rx="8"', 'rx="0"');

// Maskable icons are cropped to as little as the central 80% circle.
const scale = 0.8;
const offset = 16 * (1 - scale);
const maskable = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" fill="${background}"/><g transform="translate(${offset} ${offset}) scale(${scale})">${artwork}</g></svg>`;

function png(svg, size, flatten = false) {
  let pipeline = sharp(Buffer.from(svg), { density: 72 * (size / 32) }).resize(size, size);
  if (flatten) pipeline = pipeline.flatten({ background });
  return pipeline.png().toBuffer();
}

for (const [path, svg, size, flatten] of [
  ['apple-touch-icon.png', fullBleed, 180, true],
  ['favicon.png', source, 256, false],
  ['icons/icon-192.png', source, 192, false],
  ['icons/icon-512.png', source, 512, false],
  ['icons/icon-maskable-192.png', maskable, 192, true],
  ['icons/icon-maskable-512.png', maskable, 512, true],
]) {
  await writeFile(`${publicDir}/${path}`, await png(svg, size, flatten));
}

// Keep README's assets/icon.svg synced with public/favicon.svg.
await writeFile(`${assetsDir}/icon.svg`, source);

// ICO supports PNG-encoded entries. Include conventional small favicon sizes.
const sizes = [16, 32, 48];
const images = await Promise.all(sizes.map((size) => png(source, size)));
const header = Buffer.alloc(6 + sizes.length * 16);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(sizes.length, 4);
let position = header.length;
images.forEach((image, index) => {
  const entry = 6 + index * 16;
  header[entry] = sizes[index];
  header[entry + 1] = sizes[index];
  header.writeUInt16LE(1, entry + 4);
  header.writeUInt16LE(32, entry + 6);
  header.writeUInt32LE(image.length, entry + 8);
  header.writeUInt32LE(position, entry + 12);
  position += image.length;
});
await writeFile(`${publicDir}/favicon.ico`, Buffer.concat([header, ...images]));
console.log('Generated PNG, Apple touch, maskable, ICO and README icons from public/favicon.svg.');
