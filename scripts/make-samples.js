#!/usr/bin/env node
// Writes random abstract PNG images into a folder so you can try Ubiquitous Garbanzo.
// Each run produces different images. No dependencies: PNGs are encoded with zlib.
//   node scripts/make-samples.js [dir] [count]

'use strict';
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const dir = path.resolve(process.argv[2] || 'media');
const count = Number(process.argv[3]) || 20;

// ---------- PNG encoding ----------

const CRC_TABLE = new Int32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});
function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function encodePng(w, h, rgb) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0; // filter: none
    rgb.copy(raw, y * (w * 3 + 1) + 1, y * w * 3, (y + 1) * w * 3);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2; // 8-bit RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------- random art ----------

const rand = (a, b) => a + Math.random() * (b - a);
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

function hsl(h, s, l) {
  const a = s * Math.min(l, 1 - l);
  const f = (n) => {
    const k = (n + h / 30) % 12;
    return 255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)));
  };
  return [f(0), f(8), f(4)];
}

function makeImage() {
  const [w, h] = pick([[1600, 1000], [1000, 1500], [1200, 1200], [1920, 1080], [1080, 1350]]);
  const hue = rand(0, 360);
  const c1 = hsl(hue, rand(0.5, 0.9), rand(0.35, 0.6));
  const c2 = hsl((hue + rand(40, 160)) % 360, rand(0.5, 0.9), rand(0.1, 0.35));
  const angle = rand(0, Math.PI * 2);
  const gx = Math.cos(angle), gy = Math.sin(angle);
  const span = Math.abs(gx) * w + Math.abs(gy) * h;

  const shapes = Array.from({ length: Math.floor(rand(4, 10)) }, () => ({
    type: pick(['circle', 'circle', 'ring', 'box']),
    x: rand(0, w), y: rand(0, h),
    r: rand(0.05, 0.3) * Math.min(w, h),
    color: hsl((hue + rand(-60, 200)) % 360, rand(0.6, 1), rand(0.45, 0.75)),
    alpha: rand(0.35, 0.85),
    soft: rand(1.5, 30),
  }));

  const rgb = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const t = Math.min(1, Math.max(0, ((x - w / 2) * gx + (y - h / 2) * gy) / span + 0.5));
      let r = c1[0] + (c2[0] - c1[0]) * t;
      let g = c1[1] + (c2[1] - c1[1]) * t;
      let b = c1[2] + (c2[2] - c1[2]) * t;
      for (const s of shapes) {
        const dx = x - s.x, dy = y - s.y;
        let d; // signed distance, negative inside
        if (s.type === 'box') d = Math.max(Math.abs(dx), Math.abs(dy)) - s.r;
        else if (s.type === 'ring') d = Math.abs(Math.hypot(dx, dy) - s.r) - s.r * 0.12;
        else d = Math.hypot(dx, dy) - s.r;
        if (d > s.soft) continue;
        const cover = s.alpha * Math.min(1, Math.max(0, 0.5 - d / s.soft));
        r += (s.color[0] - r) * cover;
        g += (s.color[1] - g) * cover;
        b += (s.color[2] - b) * cover;
      }
      const n = (Math.random() - 0.5) * 6; // a little grain
      const i = (y * w + x) * 3;
      rgb[i] = r + n; rgb[i + 1] = g + n; rgb[i + 2] = b + n;
    }
  }
  return { w, h, png: encodePng(w, h, rgb) };
}

fs.mkdirSync(dir, { recursive: true });
const stamp = Date.now().toString(36).slice(-4);
for (let i = 1; i <= count; i++) {
  const { w, h, png } = makeImage();
  const name = `random-${stamp}-${String(i).padStart(2, '0')}.png`;
  fs.writeFileSync(path.join(dir, name), png);
  console.log(`${name}  ${w}×${h}  ${(png.length / 1024).toFixed(0)} KB`);
}
console.log(`Wrote ${count} random images to ${dir}`);
