#!/usr/bin/env node
// Writes a short random test video (H.264 in MP4) with no dependencies.
//   node scripts/make-video.js [dir] [seconds]
//
// How: the encoder never compresses pixels. Every 16×16 macroblock that changed
// since the previous frame is stored raw (H.264 "I_PCM"); unchanged ones are
// marked "skip", which tells the decoder to copy them from the previous frame.
// The scene is a static gradient with bouncing shapes and a progress bar, so
// most blocks are skipped and the file stays a few MB per second. No audio.

'use strict';
const fs = require('node:fs');
const path = require('node:path');

const dir = path.resolve(process.argv[2] || 'media');
const seconds = Math.min(30, Number(process.argv[3]) || 6);

const W = 640, H = 360;                 // displayed size
const MBW = Math.ceil(W / 16), MBH = Math.ceil(H / 16);
const CW = MBW * 16, CH = MBH * 16;     // coded size (multiple of 16), cropped back to W×H
const FPS = 24;
const FRAMES = Math.round(seconds * FPS);
const GOP = FPS * 2;                    // a keyframe every 2 seconds, so seeking stays quick

// ---------- bit writing ----------

class BitWriter {
  constructor(size = 4096) { this.buf = Buffer.alloc(size); this.pos = 0; this.bit = 0; }
  grow(n) {
    if (this.pos + n + 1 <= this.buf.length) return;
    const next = Buffer.alloc(Math.max(this.buf.length * 2, this.pos + n + 1));
    this.buf.copy(next);
    this.buf = next;
  }
  b(v) {
    this.grow(1);
    if (v) this.buf[this.pos] |= 0x80 >> this.bit;
    if (++this.bit === 8) { this.bit = 0; this.pos++; }
  }
  u(n, v) { for (let i = n - 1; i >= 0; i--) this.b((v >>> i) & 1); }
  ue(v) { const x = v + 1, len = 32 - Math.clz32(x); this.u(len - 1, 0); this.u(len, x); }
  se(v) { this.ue(v <= 0 ? -2 * v : 2 * v - 1); }
  align() { while (this.bit) this.b(0); }
  trailing() { this.b(1); this.align(); }
  bytes(src) { this.grow(src.length); src.copy(this.buf, this.pos); this.pos += src.length; }
  done() { return this.buf.subarray(0, this.pos + (this.bit ? 1 : 0)); }
}

// NAL unit: header byte + payload with emulation-prevention bytes inserted.
function nal(header, rbsp) {
  const out = Buffer.alloc(1 + rbsp.length + Math.ceil(rbsp.length / 2));
  out[0] = header;
  let o = 1, zeros = 0;
  for (let i = 0; i < rbsp.length; i++) {
    const v = rbsp[i];
    if (zeros >= 2 && v <= 3) { out[o++] = 3; zeros = 0; }
    out[o++] = v;
    zeros = v === 0 ? zeros + 1 : 0;
  }
  return out.subarray(0, o);
}

// ---------- H.264 parameter sets ----------

const PROFILE = 66, COMPAT = 0xc0, LEVEL = 51; // Constrained Baseline, level 5.1
const LOG2_MAX_FRAME_NUM = 8;

function sps() {
  const w = new BitWriter();
  w.u(8, PROFILE); w.u(8, COMPAT); w.u(8, LEVEL);
  w.ue(0);                         // seq_parameter_set_id
  w.ue(LOG2_MAX_FRAME_NUM - 4);
  w.ue(2);                         // pic_order_cnt_type 2: output order = decode order
  w.ue(1);                         // max_num_ref_frames
  w.b(0);                          // gaps_in_frame_num_value_allowed_flag
  w.ue(MBW - 1); w.ue(MBH - 1);
  w.b(1);                          // frame_mbs_only_flag
  w.b(1);                          // direct_8x8_inference_flag
  const cropBottom = (CH - H) / 2, cropRight = (CW - W) / 2;
  if (cropBottom || cropRight) { w.b(1); w.ue(0); w.ue(cropRight); w.ue(0); w.ue(cropBottom); } else w.b(0);
  w.b(0);                          // vui_parameters_present_flag
  w.trailing();
  return nal(0x67, w.done());
}

function pps() {
  const w = new BitWriter();
  w.ue(0); w.ue(0);                // pps id, sps id
  w.b(0);                          // CAVLC
  w.b(0);                          // bottom_field_pic_order_in_frame_present_flag
  w.ue(0);                         // num_slice_groups_minus1
  w.ue(0); w.ue(0);                // num_ref_idx_l0/l1_default_active_minus1
  w.b(0); w.u(2, 0);               // no weighted prediction
  w.se(0); w.se(0); w.se(0);       // pic_init_qp, pic_init_qs, chroma_qp_index_offset
  w.b(1);                          // deblocking_filter_control_present_flag (so slices can turn it off)
  w.b(0); w.b(0);                  // constrained_intra_pred, redundant_pic_cnt_present
  w.trailing();
  return nal(0x68, w.done());
}

// ---------- slices ----------

// Copy one macroblock (256 luma + 64 Cb + 64 Cr samples) into the bitstream.
function writePcm(w, f, mx, my) {
  w.align();
  w.grow(384);
  const buf = w.buf;
  let o = w.pos;
  for (let y = 0; y < 16; y++) {
    const row = (my * 16 + y) * CW + mx * 16;
    for (let x = 0; x < 16; x++) buf[o++] = f.y[row + x];
  }
  for (const plane of [f.u, f.v]) {
    for (let y = 0; y < 8; y++) {
      const row = (my * 8 + y) * (CW / 2) + mx * 8;
      for (let x = 0; x < 8; x++) buf[o++] = plane[row + x];
    }
  }
  w.pos = o;
}

function mbEqual(a, b, mx, my) {
  for (let y = 0; y < 16; y++) {
    const row = (my * 16 + y) * CW + mx * 16;
    for (let x = 0; x < 16; x++) if (a.y[row + x] !== b.y[row + x]) return false;
  }
  for (const p of ['u', 'v']) {
    for (let y = 0; y < 8; y++) {
      const row = (my * 8 + y) * (CW / 2) + mx * 8;
      for (let x = 0; x < 8; x++) if (a[p][row + x] !== b[p][row + x]) return false;
    }
  }
  return true;
}

function slice(frame, prev, { idr, frameNum, idrId }) {
  const w = new BitWriter(MBW * MBH * 390 + 64);
  w.ue(0);                         // first_mb_in_slice
  w.ue(idr ? 7 : 5);               // slice_type: I or P (all slices in picture)
  w.ue(0);                         // pps id
  w.u(LOG2_MAX_FRAME_NUM, frameNum);
  if (idr) w.ue(idrId);
  if (!idr) { w.b(0); w.b(0); }    // num_ref_idx_active_override_flag, ref_pic_list_modification_flag_l0
  if (idr) { w.b(0); w.b(0); }     // no_output_of_prior_pics_flag, long_term_reference_flag
  else w.b(0);                     // adaptive_ref_pic_marking_mode_flag
  w.se(0);                         // slice_qp_delta
  w.ue(1);                         // disable_deblocking_filter_idc: keep pixels exact

  let skipRun = 0;
  for (let my = 0; my < MBH; my++) {
    for (let mx = 0; mx < MBW; mx++) {
      if (!idr && mbEqual(frame, prev, mx, my)) { skipRun++; continue; }
      if (!idr) { w.ue(skipRun); skipRun = 0; }
      w.ue(idr ? 25 : 30);         // mb_type I_PCM (25 in I slices, 5 + 25 in P slices)
      writePcm(w, frame, mx, my);
    }
  }
  if (!idr && skipRun) w.ue(skipRun);
  w.trailing();
  return nal(idr ? 0x65 : 0x61, w.done());
}

// ---------- the random scene ----------

const rand = (a, b) => a + Math.random() * (b - a);
function hsl(h, s, l) {
  const a = s * Math.min(l, 1 - l);
  const f = (n) => { const k = (n + h / 30) % 12; return l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)); };
  return [f(0), f(8), f(4)];
}
// BT.601 limited range; samples kept in 1..254.
const clamp = (v) => (v < 1 ? 1 : v > 254 ? 254 : Math.round(v));
const toY = ([r, g, b]) => 16 + 65.481 * r + 128.553 * g + 24.966 * b;
const toU = ([r, g, b]) => 128 - 37.797 * r - 74.203 * g + 112 * b;
const toV = ([r, g, b]) => 128 + 112 * r - 93.786 * g - 18.214 * b;

const hue = rand(0, 360);
const bgA = hsl(hue, 0.65, 0.42), bgB = hsl((hue + rand(60, 160)) % 360, 0.7, 0.16);
const shapes = Array.from({ length: Math.floor(rand(3, 6)) }, () => {
  const r = rand(22, 60);
  const c = hsl((hue + rand(90, 270)) % 360, rand(0.7, 1), rand(0.55, 0.75));
  return {
    r, square: Math.random() < 0.35,
    x: rand(r, W - r), y: rand(r, H - 30 - r),
    vx: rand(90, 260) * (Math.random() < 0.5 ? -1 : 1) / FPS,
    vy: rand(90, 260) * (Math.random() < 0.5 ? -1 : 1) / FPS,
    yuv: [toY(c), toU(c), toV(c)],
  };
});
const barColor = hsl((hue + 180) % 360, 0.9, 0.65);
const barYuv = [toY(barColor), toU(barColor), toV(barColor)];
const trackYuv = [toY([0, 0, 0]) + 30, 128, 128];

// Full-resolution YUV of the static background.
const bg = { y: new Float32Array(CW * CH), u: new Float32Array(CW * CH), v: new Float32Array(CW * CH) };
for (let y = 0; y < CH; y++) {
  for (let x = 0; x < CW; x++) {
    const t = Math.min(1, (x / W) * 0.6 + (y / H) * 0.4);
    const rgb = bgA.map((a, i) => a + (bgB[i] - a) * t);
    const i = y * CW + x;
    bg.y[i] = toY(rgb); bg.u[i] = toU(rgb); bg.v[i] = toV(rgb);
  }
}

function renderFrame(n) {
  const Y = Float32Array.from(bg.y), U = Float32Array.from(bg.u), V = Float32Array.from(bg.v);
  const paint = (x, y, yuv, cover) => {
    const i = y * CW + x;
    Y[i] += (yuv[0] - Y[i]) * cover; U[i] += (yuv[1] - U[i]) * cover; V[i] += (yuv[2] - V[i]) * cover;
  };
  for (const s of shapes) {
    const x0 = Math.max(0, Math.floor(s.x - s.r - 2)), x1 = Math.min(W - 1, Math.ceil(s.x + s.r + 2));
    const y0 = Math.max(0, Math.floor(s.y - s.r - 2)), y1 = Math.min(H - 1, Math.ceil(s.y + s.r + 2));
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const dx = x + 0.5 - s.x, dy = y + 0.5 - s.y;
        const d = s.square ? Math.max(Math.abs(dx), Math.abs(dy)) - s.r : Math.hypot(dx, dy) - s.r;
        const cover = Math.min(1, Math.max(0, 0.5 - d));  // 1px anti-aliased edge
        if (cover > 0) paint(x, y, s.yuv, cover);
      }
    }
  }
  // Progress bar along the bottom, so looping and seeking are easy to see.
  const filled = Math.round(((n + 1) / FRAMES) * (W - 40));
  for (let y = H - 18; y < H - 10; y++) {
    for (let x = 20; x < W - 20; x++) paint(x, y, x - 20 < filled ? barYuv : trackYuv, 1);
  }

  // Quantize; average chroma over 2×2 for 4:2:0.
  const f = { y: new Uint8Array(CW * CH), u: new Uint8Array((CW / 2) * (CH / 2)), v: new Uint8Array((CW / 2) * (CH / 2)) };
  for (let i = 0; i < CW * CH; i++) f.y[i] = clamp(Y[i]);
  for (let y = 0; y < CH / 2; y++) {
    for (let x = 0; x < CW / 2; x++) {
      const i = 2 * y * CW + 2 * x;
      const o = y * (CW / 2) + x;
      f.u[o] = clamp((U[i] + U[i + 1] + U[i + CW] + U[i + CW + 1]) / 4);
      f.v[o] = clamp((V[i] + V[i + 1] + V[i + CW] + V[i + CW + 1]) / 4);
    }
  }
  return f;
}

function step() {
  for (const s of shapes) {
    s.x += s.vx; s.y += s.vy;
    if (s.x < s.r) { s.x = s.r; s.vx *= -1; }
    if (s.x > W - s.r) { s.x = W - s.r; s.vx *= -1; }
    if (s.y < s.r) { s.y = s.r; s.vy *= -1; }
    if (s.y > H - 30 - s.r) { s.y = H - 30 - s.r; s.vy *= -1; }
  }
}

// ---------- MP4 container ----------

const u8 = (v) => Buffer.from([v]);
const u16 = (v) => { const b = Buffer.alloc(2); b.writeUInt16BE(v & 0xffff); return b; };
const u24 = (v) => Buffer.from([(v >> 16) & 255, (v >> 8) & 255, v & 255]);
const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32BE(v >>> 0); return b; };
const box = (type, ...parts) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([u32(8 + body.length), Buffer.from(type, 'ascii'), body]);
};
const fullBox = (type, version, flags, ...parts) => box(type, u8(version), u24(flags), ...parts);
const MATRIX = Buffer.concat([0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000].map(u32));
const zeros = (n) => Buffer.alloc(n);

function mp4(samples, keyframes, spsNal, ppsNal) {
  const TIMESCALE = 90000, DELTA = TIMESCALE / FPS;
  const durMedia = samples.length * DELTA;
  const durMovie = Math.round((samples.length / FPS) * 1000);

  const avcC = box('avcC', u8(1), u8(PROFILE), u8(COMPAT), u8(LEVEL), u8(0xff), u8(0xe1),
    u16(spsNal.length), spsNal, u8(1), u16(ppsNal.length), ppsNal);
  const compressor = zeros(32);
  compressor.write('\x09garbanzo', 0, 'latin1');
  const avc1 = box('avc1', zeros(6), u16(1), u16(0), u16(0), zeros(12), u16(W), u16(H),
    u32(0x00480000), u32(0x00480000), u32(0), u16(1), compressor, u16(0x18), u16(0xffff), avcC);

  const moov = (mdatOffset) => box('moov',
    fullBox('mvhd', 0, 0, u32(0), u32(0), u32(1000), u32(durMovie), u32(0x00010000), u16(0x0100),
      zeros(10), MATRIX, zeros(24), u32(2)),
    box('trak',
      fullBox('tkhd', 0, 3, u32(0), u32(0), u32(1), u32(0), u32(durMovie), zeros(8), u16(0), u16(0),
        u16(0), u16(0), MATRIX, u32(W << 16), u32(H << 16)),
      box('mdia',
        fullBox('mdhd', 0, 0, u32(0), u32(0), u32(TIMESCALE), u32(durMedia), u16(0x55c4), u16(0)),
        fullBox('hdlr', 0, 0, u32(0), Buffer.from('vide'), zeros(12), Buffer.from('VideoHandler\0')),
        box('minf',
          fullBox('vmhd', 0, 1, zeros(8)),
          box('dinf', fullBox('dref', 0, 0, u32(1), fullBox('url ', 0, 1))),
          box('stbl',
            fullBox('stsd', 0, 0, u32(1), avc1),
            fullBox('stts', 0, 0, u32(1), u32(samples.length), u32(DELTA)),
            fullBox('stss', 0, 0, u32(keyframes.length), ...keyframes.map((k) => u32(k + 1))),
            fullBox('stsc', 0, 0, u32(1), u32(1), u32(samples.length), u32(1)),
            fullBox('stsz', 0, 0, u32(0), u32(samples.length), ...samples.map((s) => u32(s.length))),
            fullBox('stco', 0, 0, u32(1), u32(mdatOffset)),
          )))));

  const ftyp = box('ftyp', Buffer.from('isom'), u32(512), Buffer.from('isomiso2avc1mp41'));
  const mdatOffset = ftyp.length + moov(0).length + 8; // moov first ("fast start")
  return Buffer.concat([ftyp, moov(mdatOffset), box('mdat', ...samples)]);
}

// ---------- go ----------

const spsNal = sps(), ppsNal = pps();
const samples = [], keyframes = [];
let prev = null, frameNum = 0, idrId = 0;
for (let n = 0; n < FRAMES; n++) {
  const frame = renderFrame(n);
  const idr = n % GOP === 0;
  if (idr) { frameNum = 0; keyframes.push(n); }
  const s = slice(frame, prev, { idr, frameNum, idrId });
  if (idr) idrId ^= 1;           // consecutive IDRs need different ids
  frameNum = (frameNum + 1) % (1 << LOG2_MAX_FRAME_NUM);
  samples.push(Buffer.concat([u32(s.length), s]));
  prev = frame;
  step();
}

fs.mkdirSync(dir, { recursive: true });
const name = `random-video-${Date.now().toString(36).slice(-4)}.mp4`;
const file = mp4(samples, keyframes, spsNal, ppsNal);
fs.writeFileSync(path.join(dir, name), file);
console.log(`${name}  ${W}×${H}  ${seconds}s @ ${FPS}fps  ${shapes.length} shapes  ${(file.length / 1048576).toFixed(1)} MB`);
console.log(`Wrote to ${dir}`);
