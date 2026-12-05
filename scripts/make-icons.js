#!/usr/bin/env node
// Rasterizes the app icon (public/icon.svg, redrawn here in code) to PNG and ICO
// with no dependencies. Run after changing the icon design:
//   node scripts/make-icons.js
// Writes build/icon.ico (Windows app), build/icon.png, public/apple-touch-icon.png
// and public/icon-512.png.

'use strict';
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const ROOT = path.join(__dirname, '..');

// ---------- geometry (in the SVG's 64×64 units) ----------

const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);

function flatten(cmds, steps = 20) {
  const pts = [];
  let cx = 0, cy = 0;
  for (const c of cmds) {
    if (c[0] === 'M') { [cx, cy] = [c[1], c[2]]; pts.push([cx, cy]); }
    if (c[0] === 'C') {
      const [, x1, y1, x2, y2, x, y] = c;
      for (let i = 1; i <= steps; i++) {
        const t = i / steps, u = 1 - t;
        pts.push([
          u * u * u * cx + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x,
          u * u * u * cy + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y,
        ]);
      }
      [cx, cy] = [x, y];
    }
  }
  return pts;
}

const BEAN = flatten([
  ['M', 18.6, 26.4],
  ['C', 21.5, 25.2, 25.5, 24.6, 29, 24.8],
  ['C', 39.5, 24.2, 47.8, 31, 47.8, 40.5],
  ['C', 47.8, 49.5, 40.5, 56, 32, 56],
  ['C', 22.8, 56, 16.2, 49, 16.4, 40.2],
  ['C', 16.5, 35.5, 18, 32, 20.4, 29.6],
  ['C', 19, 28.8, 18.3, 27.6, 18.6, 26.4],
]);
const CREASE = flatten([['M', 21.6, 29.4], ['C', 25.2, 31.8, 27.2, 35.8, 27.1, 40.6]]);
const BEAN_BOX = BEAN.reduce((b, [x, y]) => [Math.min(b[0], x), Math.min(b[1], y), Math.max(b[2], x), Math.max(b[3], y)], [Infinity, Infinity, -Infinity, -Infinity]);

function insidePolygon(pts, x, y) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i], [xj, yj] = pts[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function distToPolyline(pts, x, y, closed) {
  let best = Infinity;
  const n = closed ? pts.length : pts.length - 1;
  for (let i = 0; i < n; i++) {
    const [ax, ay] = pts[i], [bx, by] = pts[(i + 1) % pts.length];
    const dx = bx - ax, dy = by - ay;
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)));
    best = Math.min(best, Math.hypot(x - ax - t * dx, y - ay - t * dy));
  }
  return best;
}

// Signed distance to a rounded rectangle, optionally rotated about (cx, cy).
function inRoundRect(x, y, rx, ry, w, h, r, deg = 0, cx = 0, cy = 0) {
  if (deg) {
    const a = (-deg * Math.PI) / 180, dx = x - cx, dy = y - cy;
    x = cx + dx * Math.cos(a) - dy * Math.sin(a);
    y = cy + dx * Math.sin(a) + dy * Math.cos(a);
  }
  const qx = Math.abs(x - (rx + w / 2)) - (w / 2 - r);
  const qy = Math.abs(y - (ry + h / 2)) - (h / 2 - r);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r <= 0;
}

const C = {
  bgTop: hex('#1f2740'), bgBottom: hex('#0d0f14'),
  blue: hex('#6aa8ff'), green: hex('#3ddc97'),
  bean0: hex('#fff0c4'), bean1: hex('#f2c56f'), bean2: hex('#c48a38'),
  outline: hex('#0d0f14'), crease: hex('#a46e28'), white: [1, 1, 1],
};
// radialGradient cx=.64 cy=.3 r=.8 in the bean's bounding box
const BW = BEAN_BOX[2] - BEAN_BOX[0], BH = BEAN_BOX[3] - BEAN_BOX[1];
const GCX = BEAN_BOX[0] + 0.64 * BW, GCY = BEAN_BOX[1] + 0.3 * BH, GR = 0.8 * Math.max(BW, BH);

// Colour of one point, painted in the same order as the SVG. Returns [r, g, b, a].
function sample(x, y) {
  if (!inRoundRect(x, y, 0, 0, 64, 64, 14)) return [0, 0, 0, 0];
  let col = mix(C.bgTop, C.bgBottom, y / 64);
  if (inRoundRect(x, y, 10, 11, 24, 31, 5, -17, 22, 26.5)) col = C.blue;
  if (inRoundRect(x, y, 30, 11, 24, 31, 5, 15, 42, 26.5)) col = C.green;
  if (x > BEAN_BOX[0] - 1.5 && x < BEAN_BOX[2] + 1.5 && y > BEAN_BOX[1] - 1.5 && y < BEAN_BOX[3] + 1.5) {
    if (insidePolygon(BEAN, x, y)) {
      const t = Math.min(1, Math.hypot(x - GCX, y - GCY) / GR);
      col = t < 0.5 ? mix(C.bean0, C.bean1, t / 0.5) : mix(C.bean1, C.bean2, (t - 0.5) / 0.5);
      if (distToPolyline(CREASE, x, y, false) <= 0.9) col = C.crease;
      const a = (28 * Math.PI) / 180, dx = x - 38.5, dy = y - 33;
      const ex = dx * Math.cos(a) - dy * Math.sin(a), ey = dx * Math.sin(a) + dy * Math.cos(a);
      if ((ex / 4.6) ** 2 + (ey / 2.8) ** 2 <= 1) col = mix(col, C.white, 0.5);
    }
    if (distToPolyline(BEAN, x, y, true) <= 1.1) col = C.outline;
  }
  return [...col, 1];
}

function render(size, ss = 5) {
  const rgba = Buffer.alloc(size * size * 4);
  const k = 64 / size;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const c = sample((px + (sx + 0.5) / ss) * k, (py + (sy + 0.5) / ss) * k);
          r += c[0] * c[3]; g += c[1] * c[3]; b += c[2] * c[3]; a += c[3];
        }
      }
      const i = (py * size + px) * 4;
      if (a > 0) { rgba[i] = Math.round((r / a) * 255); rgba[i + 1] = Math.round((g / a) * 255); rgba[i + 2] = Math.round((b / a) * 255); }
      rgba[i + 3] = Math.round((a / (ss * ss)) * 255);
    }
  }
  return rgba;
}

// ---------- encoders ----------

const CRC = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c; });
function crc32(buf) { let c = -1; for (const v of buf) c = CRC[(c ^ v) & 255] ^ (c >>> 8); return (c ^ -1) >>> 0; }
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function png(size, rgba) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6; // RGBA
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}
// ICO holding PNG images (supported since Windows Vista).
function ico(images) {
  const head = Buffer.alloc(6 + 16 * images.length);
  head.writeUInt16LE(0, 0); head.writeUInt16LE(1, 2); head.writeUInt16LE(images.length, 4);
  let offset = head.length;
  images.forEach(({ size, data }, i) => {
    const e = 6 + 16 * i;
    head[e] = size >= 256 ? 0 : size; head[e + 1] = size >= 256 ? 0 : size;
    head.writeUInt16LE(1, e + 4); head.writeUInt16LE(32, e + 6);
    head.writeUInt32LE(data.length, e + 8); head.writeUInt32LE(offset, e + 12);
    offset += data.length;
  });
  return Buffer.concat([head, ...images.map((i) => i.data)]);
}

// ---------- go ----------

const out = (rel, data) => {
  const file = path.join(ROOT, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
  console.log(`${rel.padEnd(28)} ${(data.length / 1024).toFixed(1)} KB`);
};
const pngOf = (size) => png(size, render(size, size <= 64 ? 8 : 4));

const icoSizes = [16, 24, 32, 48, 64, 128, 256];
out('build/icon.ico', ico(icoSizes.map((size) => ({ size, data: pngOf(size) }))));
out('build/icon.png', pngOf(512));
out('public/icon-512.png', pngOf(512));
// iOS draws its own rounded corners and ignores transparency, so fill the corners.
const touch = render(180, 4);
for (let i = 0; i < touch.length; i += 4) {
  const a = touch[i + 3] / 255;
  for (let c = 0; c < 3; c++) touch[i + c] = Math.round(touch[i + c] * a + 13 * (1 - a));
  touch[i + 3] = 255;
}
out('public/apple-touch-icon.png', png(180, touch));
