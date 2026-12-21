// One vector mark for Windows, the tray and the in-app artwork.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Resvg } from '@resvg/resvg-js';
import assert from 'node:assert/strict';

const resources = fileURLToPath(new URL('../resources/', import.meta.url));
const brand = path.join(resources, 'brand');
const mark = fs
  .readFileSync(path.join(brand, 'lingxi-mark.svg'), 'utf8')
  .trim()
  .replace(/^<svg[^>]*>|<\/svg>$/g, '');
const sizes = [16, 20, 24, 32, 40, 48, 64, 96, 128, 256];
function forSize(size) {
  const mini = size <= 32;
  const source = mini ? mark.replace(/<g id="landscape">[\s\S]*?<\/g>\s*<path d="M23/, '<circle cx="115" cy="59" r="16" fill="#ffca8f"/><path d="M23').replace('r="3" fill="white"', 'r="6" fill="white"') : mark;
  const art = `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200" viewBox="0 0 200 200"><g transform="translate(0 30)">${source}</g></svg>`;
  const buf = new Resvg(art, { fitTo: { mode: 'width', value: size } }).render().asPng();
  assert.equal(buf.readUInt32BE(16), size);
  assert.equal(buf.readUInt32BE(20), size);
  return buf;
}
const entries = sizes.map(forSize);
const header = Buffer.alloc(6 + 16 * sizes.length);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(entries.length, 4);
let pos = header.length;
entries.forEach((png, i) => {
  const slot = 6 + i * 16;
  header[slot] = header[slot + 1] = sizes[i] % 256;
  header.writeUInt16LE(1, slot + 4);
  header.writeUInt16LE(32, slot + 6);
  header.writeUInt32LE(png.length, slot + 8);
  header.writeUInt32LE(pos, slot + 12);
  pos += png.length;
});
function output(file, data) {
  if (process.argv.includes('--check')) {
    assert.ok(fs.readFileSync(file).equals(data), file + ' needs a rebuild');
  } else if (!fs.existsSync(file) || !fs.readFileSync(file).equals(data)) {
    fs.writeFileSync(file, data);
  }
}
output(path.join(resources, 'lingxi.ico'), Buffer.concat([header, ...entries]));
output(path.join(brand, 'lingxi-tray.png'), entries[sizes.indexOf(32)]);
output(path.join(brand, 'lingxi-window.png'), entries.at(-1));
console.log('Lingxi Windows · ' + sizes.join(', ') + ' px');
