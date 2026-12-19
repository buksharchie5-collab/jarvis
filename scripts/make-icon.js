'use strict';
// Generates build/icon.png (512) and build/icon.ico (256, PNG-in-ICO) with no dependencies.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const CRC_TABLE = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(size, pixel) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      const [r, g, b, a] = pixel(x, y, size);
      const o = y * (size * 4 + 1) + 1 + x * 4;
      raw[o] = r; raw[o + 1] = g; raw[o + 2] = b; raw[o + 3] = a;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
  ]);
}

const smooth = (e0, e1, x) => { const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0))); return t * t * (3 - 2 * t); };
const band = (r, a, b, aa) => smooth(a - aa, a + aa, r) * (1 - smooth(b - aa, b + aa, r));

function reactorPixel(x, y, size) {
  const cx = size / 2; const cy = size / 2;
  const dx = (x + 0.5 - cx) / (size / 2); const dy = (y + 0.5 - cy) / (size / 2);
  const r = Math.sqrt(dx * dx + dy * dy);
  const ang = Math.atan2(dy, dx);
  const aa = 1.5 / size;
  let a = 0; let i = 0;
  // dark disc background
  const disc = 1 - smooth(0.97 - aa, 0.97 + aa, r);
  // rings
  i = Math.max(i, band(r, 0.88, 0.95, aa));
  const seg = Math.cos(ang * 3) > -0.6 ? 1 : 0;
  i = Math.max(i, band(r, 0.7, 0.78, aa) * seg);
  const coil = Math.cos(ang * 10) > -0.2 ? 1 : 0;
  i = Math.max(i, band(r, 0.38, 0.58, aa) * coil * 0.75);
  // core glow
  const core = Math.max(0, 1 - r / 0.33);
  i = Math.max(i, core * core * 1.2);
  a = Math.max(disc * 0.92, Math.min(1, i));
  const white = core > 0.55 ? (core - 0.55) / 0.45 : 0;
  const R = Math.round((8 + i * 71) * (1 - white) + 255 * white);
  const G = Math.round((18 + i * 198) * (1 - white) + 255 * white);
  const B = Math.round((30 + i * 225) * (1 - white) + 255 * white);
  return [Math.min(255, R), Math.min(255, G), Math.min(255, B), Math.round(a * 255)];
}

const out = path.join(__dirname, '..', 'build');
fs.mkdirSync(out, { recursive: true });
const png512 = png(512, reactorPixel);
const png256 = png(256, reactorPixel);
fs.writeFileSync(path.join(out, 'icon.png'), png512);

// ICO container holding a single 256x256 PNG.
const header = Buffer.alloc(6); header.writeUInt16LE(0, 0); header.writeUInt16LE(1, 2); header.writeUInt16LE(1, 4);
const entry = Buffer.alloc(16);
entry[0] = 0; entry[1] = 0; entry[2] = 0; entry[3] = 0;
entry.writeUInt16LE(1, 4); entry.writeUInt16LE(32, 6);
entry.writeUInt32LE(png256.length, 8); entry.writeUInt32LE(22, 12);
fs.writeFileSync(path.join(out, 'icon.ico'), Buffer.concat([header, entry, png256]));
console.log('Wrote build/icon.png and build/icon.ico');
