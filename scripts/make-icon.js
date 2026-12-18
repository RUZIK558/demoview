'use strict';

// Generates assets/icon.png (256x256) and assets/icon.ico from a vector-like description.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const SIZE = 256;
const SS = 3; // supersampling
const N = SIZE * SS;

function px() {
  const buf = new Float32Array(N * N * 4); // premultiplied rgba 0..1
  return buf;
}
function blend(buf, x, y, r, g, b, a) {
  if (a <= 0 || x < 0 || y < 0 || x >= N || y >= N) return;
  const i = (y * N + x) * 4;
  buf[i] = r * a + buf[i] * (1 - a);
  buf[i + 1] = g * a + buf[i + 1] * (1 - a);
  buf[i + 2] = b * a + buf[i + 2] * (1 - a);
  buf[i + 3] = a + buf[i + 3] * (1 - a);
}
function hex(h) {
  const v = parseInt(h.replace('#', ''), 16);
  return [((v >> 16) & 255) / 255, ((v >> 8) & 255) / 255, (v & 255) / 255];
}
function aa(d) { // d: signed distance in supersampled pixels (negative inside)
  return Math.max(0, Math.min(1, 0.5 - d));
}
function sdRoundRect(x, y, cx, cy, hw, hh, r) {
  const dx = Math.abs(x - cx) - hw + r, dy = Math.abs(y - cy) - hh + r;
  const ox = Math.max(dx, 0), oy = Math.max(dy, 0);
  return Math.sqrt(ox * ox + oy * oy) + Math.min(Math.max(dx, dy), 0) - r;
}

const buf = px();
const scale = N / 256; // map 256-design units to supersampled px
const S = (v) => v * scale;

function forBBox(x0, y0, x1, y1, fn) {
  const ix0 = Math.max(0, Math.floor(x0)), iy0 = Math.max(0, Math.floor(y0));
  const ix1 = Math.min(N - 1, Math.ceil(x1)), iy1 = Math.min(N - 1, Math.ceil(y1));
  for (let y = iy0; y <= iy1; y++) for (let x = ix0; x <= ix1; x++) fn(x + 0.5, y + 0.5);
}

// Background rounded square
{
  const c1 = hex('#12203a'), c2 = hex('#0a1220');
  forBBox(0, 0, N, N, (x, y) => {
    const d = sdRoundRect(x, y, N / 2, N / 2, S(118), S(118), S(56));
    if (d > 2) return;
    const t = (x + y) / (2 * N);
    const r = c1[0] + (c2[0] - c1[0]) * t, g = c1[1] + (c2[1] - c1[1]) * t, b = c1[2] + (c2[2] - c1[2]) * t;
    blend(buf, x, y, r, g, b, aa(d));
  });
}
// Inner radial glow
{
  const glow = hex('#4da3ff');
  forBBox(S(28), S(28), S(228), S(228), (x, y) => {
    const dd = Math.hypot(x - N / 2, y - N / 2);
    const a = Math.max(0, 1 - dd / S(110)) * 0.22;
    if (a > 0) blend(buf, x, y, glow[0], glow[1], glow[2], a);
  });
}
// Border
{
  const col = hex('#27405f');
  forBBox(0, 0, N, N, (x, y) => {
    const d = Math.abs(sdRoundRect(x, y, N / 2, N / 2, S(118), S(118), S(56))) - S(1.6);
    blend(buf, x, y, col[0], col[1], col[2], aa(d) * 0.9);
  });
}
// Rings
function ring(radius, w, color, alpha) {
  const c = hex(color);
  forBBox(N / 2 - S(radius + 4), N / 2 - S(radius + 4), N / 2 + S(radius + 4), N / 2 + S(radius + 4), (x, y) => {
    const d = Math.abs(Math.hypot(x - N / 2, y - N / 2) - S(radius)) - S(w / 2);
    blend(buf, x, y, c[0], c[1], c[2], aa(d) * alpha);
  });
}
ring(86, 5, '#243a58', 1);
ring(60, 5, '#2a4668', 1);
ring(34, 5, '#32547c', 1);
// Sweep wedge
{
  const c = hex('#5aa7ff');
  const ang0 = -Math.PI / 2, ang1 = -Math.PI / 4;
  forBBox(N / 2 - S(86), N / 2 - S(86), N / 2 + S(86), N / 2 + S(86), (x, y) => {
    const dx = x - N / 2, dy = y - N / 2;
    const dist = Math.hypot(dx, dy);
    if (dist > S(86)) return;
    let ang = Math.atan2(dy, dx);
    if (ang < ang0 - 0.001) ang += Math.PI * 2;
    if (ang < ang0 || ang > ang1) return;
    const a = aa(dist - S(86)) * 0.62 * (0.35 + 0.65 * (dist / S(86)));
    blend(buf, x, y, c[0], c[1], c[2], a);
  });
}
// Sweep line
{
  const c = hex('#7cc0ff');
  const a1 = -Math.PI / 4;
  forBBox(N / 2 - S(90), N / 2 - S(90), N / 2 + S(90), N / 2 + S(90), (x, y) => {
    const dx = x - N / 2, dy = y - N / 2;
    const dist = Math.hypot(dx, dy);
    if (dist > S(88) || dist < 0) return;
    // distance to ray from center at angle a1
    const px_ = Math.cos(a1), py_ = Math.sin(a1);
    const proj = dx * px_ + dy * py_;
    if (proj < 0) return;
    const perp = Math.abs(dx * py_ - dy * px_);
    const d = perp - S(3);
    blend(buf, x, y, c[0], c[1], c[2], aa(d));
  });
}
// Blips
function blip(cxd, cyd, r, color, haloColor) {
  const c = hex(color);
  if (haloColor) {
    const hc = hex(haloColor);
    forBBox((cxd - r * 3.2) * scale, (cyd - r * 3.2) * scale, (cxd + r * 3.2) * scale, (cyd + r * 3.2) * scale, (x, y) => {
      const dd = Math.hypot(x - S(cxd), y - S(cyd));
      if (dd < S(r * 3.2)) blend(buf, x, y, hc[0], hc[1], hc[2], Math.max(0, 1 - dd / S(r * 3.2)) * 0.45);
    });
  }
  forBBox(S(cxd - r - 4), S(cyd - r - 4), S(cxd + r + 4), S(cyd + r + 4), (x, y) => {
    const d = Math.hypot(x - S(cxd), y - S(cyd)) - S(r);
    blend(buf, x, y, c[0], c[1], c[2], aa(d));
  });
}
blip(178, 88, 16, '#ffb02e', '#ffb02e');
blip(80, 172, 14, '#5aa7ff', '#5aa7ff');
blip(128, 128, 10, '#eaf3ff', '#9fd0ff');

// Downsample to 256 RGBA (straight alpha)
const out = Buffer.alloc(SIZE * SIZE * 4);
for (let y = 0; y < SIZE; y++) {
  for (let x = 0; x < SIZE; x++) {
    let r = 0, g = 0, b = 0, a = 0;
    for (let sy = 0; sy < SS; sy++) for (let sx = 0; sx < SS; sx++) {
      const i = ((y * SS + sy) * N + (x * SS + sx)) * 4;
      r += buf[i]; g += buf[i + 1]; b += buf[i + 2]; a += buf[i + 3];
    }
    const n = SS * SS;
    r /= n; g /= n; b /= n; a /= n;
    const o = (y * SIZE + x) * 4;
    if (a > 0.0001) {
      out[o] = Math.round(Math.min(1, r / a) * 255);
      out[o + 1] = Math.round(Math.min(1, g / a) * 255);
      out[o + 2] = Math.round(Math.min(1, b / a) * 255);
      out[o + 3] = Math.round(Math.min(1, a) * 255);
    } else {
      out[o] = out[o + 1] = out[o + 2] = out[o + 3] = 0;
    }
  }
}

// PNG encode
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(bufs) {
  let c = 0xFFFFFFFF;
  for (const b of bufs) for (let i = 0; i < b.length; i++) c = CRC_TABLE[(c ^ b[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32([t, data]), 0);
  return Buffer.concat([len, t, data, crc]);
}
function makePng(w, h, rgba) {
  const sig = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0;
    rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

const png = makePng(SIZE, SIZE, out);
const assets = path.join(__dirname, '..', 'assets');
fs.mkdirSync(assets, { recursive: true });
fs.writeFileSync(path.join(assets, 'icon.png'), png);

// ICO with single 256x256 PNG payload
const ico = Buffer.alloc(6 + 16);
ico.writeUInt16LE(0, 0); ico.writeUInt16LE(1, 2); ico.writeUInt16LE(1, 4);
ico[6] = 0; ico[7] = 0; // 256
ico[8] = 0; ico[9] = 0;
ico.writeUInt16LE(1, 10); ico.writeUInt16LE(32, 12);
ico.writeUInt32LE(png.length, 14); ico.writeUInt32LE(22, 18);
fs.writeFileSync(path.join(assets, 'icon.ico'), Buffer.concat([ico, png]));
console.log('icon.png', png.length, 'bytes; icon.ico written:', path.join(assets, 'icon.ico'));
