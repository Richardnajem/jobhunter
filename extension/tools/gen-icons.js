#!/usr/bin/env node
/*
 * Generates extension icons (16/32/48/128) as PNG files with zero dependencies.
 * Design: indigo rounded square with a white checkmark and an amber "AI" dot.
 * Run: node tools/gen-icons.js
 */
'use strict';

const zlib = require('zlib');
const fs = require('fs');
const path = require('path');

const OUT_DIR = path.join(__dirname, '..', 'icons');

// ---------- minimal PNG encoder ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 6;  // color type RGBA
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0; // filter: none
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([
    sig,
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------- drawing ----------
function clamp01(v) { return Math.max(0, Math.min(1, v)); }

function lerp(a, b, t) { return a + (b - a) * t; }

function hex(c) {
  return [parseInt(c.slice(1, 3), 16), parseInt(c.slice(3, 5), 16), parseInt(c.slice(5, 7), 16)];
}

const TOP = hex('#6366f1');    // indigo-500
const BOTTOM = hex('#4338ca'); // indigo-700
const WHITE = hex('#ffffff');
const AMBER = hex('#fbbf24');

// distance from point (px,py) to segment (ax,ay)-(bx,by)
function distToSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  const cx = ax + t * dx, cy = ay + t * dy;
  return Math.hypot(px - cx, py - cy);
}

function inRoundedRect(u, v, r) {
  if (u < r && v < r) return Math.hypot(u - r, v - r) <= r;
  if (u > 1 - r && v < r) return Math.hypot(u - (1 - r), v - r) <= r;
  if (u < r && v > 1 - r) return Math.hypot(u - r, v - (1 - r)) <= r;
  if (u > 1 - r && v > 1 - r) return Math.hypot(u - (1 - r), v - (1 - r)) <= r;
  return u >= r && u <= 1 - r && v >= r && v <= 1 - r;
}

function makeIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const r = 0.22;
  const checkThickness = 0.13;
  // checkmark polyline points (normalized)
  const segs = [
    [0.30, 0.56, 0.44, 0.70],
    [0.44, 0.70, 0.72, 0.34],
  ];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = (x + 0.5) / size;
      const v = (y + 0.5) / size;
      let col = [0, 0, 0], a = 0;
      if (inRoundedRect(u, v, r)) {
        const t = clamp01((v - 0.0) / 1.0);
        col = [lerp(TOP[0], BOTTOM[0], t), lerp(TOP[1], BOTTOM[1], t), lerp(TOP[2], BOTTOM[2], t)];
        a = 255;
      }
      // white checkmark
      if (a > 0) {
        let d = Infinity;
        for (const s of segs) d = Math.min(d, distToSegment(u, v, s[0], s[1], s[2], s[3]));
        if (d <= checkThickness / 2) { col = WHITE; }
      }
      // amber AI dot, top-right
      if (a > 0) {
        const du = u - 0.74, dv = v - 0.26;
        if (Math.hypot(du, dv) <= 0.075) { col = AMBER; }
      }
      const i = (y * size + x) * 4;
      rgba[i] = Math.round(col[0]);
      rgba[i + 1] = Math.round(col[1]);
      rgba[i + 2] = Math.round(col[2]);
      rgba[i + 3] = a;
    }
  }
  return encodePng(size, size, rgba);
}

fs.mkdirSync(OUT_DIR, { recursive: true });
for (const size of [16, 32, 48, 128]) {
  const file = path.join(OUT_DIR, `icon${size}.png`);
  fs.writeFileSync(file, makeIcon(size));
  console.log('wrote', file);
}