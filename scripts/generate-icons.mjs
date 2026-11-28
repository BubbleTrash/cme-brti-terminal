import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const tBuf = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([tBuf, data])), 0);
  return Buffer.concat([len, tBuf, data, crc]);
}

function encodePng(size, rgb) {
  const raw = Buffer.alloc(size * (1 + size * 3));
  for (let y = 0; y < size; y++) {
    raw[y * (1 + size * 3)] = 0;
    rgb.copy(raw, y * (1 + size * 3) + 1, y * size * 3, (y + 1) * size * 3);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

function renderIcon(size, maskable = false) {
  const buf = Buffer.alloc(size * size * 3);
  const setPx = (x, y, r, g, b) => {
    const ix = Math.round(x), iy = Math.round(y);
    if (ix < 0 || iy < 0 || ix >= size || iy >= size) return;
    const o = (iy * size + ix) * 3;
    buf[o] = r; buf[o + 1] = g; buf[o + 2] = b;
  };
  const drawRect = (x0, y0, x1, y1, col) => {
    for (let y = Math.floor(y0); y <= Math.ceil(y1); y++)
      for (let x = Math.floor(x0); x <= Math.ceil(x1); x++) setPx(x, y, ...col);
  };
  const drawLine = (x0, y0, x1, y1, w, col) => {
    const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0)) * 2 + 1, r = w * 0.5;
    for (let i = 0; i <= steps; i++) {
      const px = x0 + ((x1 - x0) * i) / steps, py = y0 + ((y1 - y0) * i) / steps;
      for (let dy = -r; dy <= r; dy++)
        for (let dx = -r; dx <= r; dx++)
          if (dx * dx + dy * dy <= r * r) setPx(px + dx, py + dy, ...col);
    }
  };
  const drawCircle = (cx, cy, r, col) => {
    for (let dy = -r; dy <= r; dy++)
      for (let dx = -r; dx <= r; dx++)
        if (dx * dx + dy * dy <= r * r) setPx(cx + dx, cy + dy, ...col);
  };

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const d = Math.min(1, Math.hypot(x - size / 2, y - size / 2) / (size * 0.72));
      setPx(x, y, Math.round(18 - 7 * d), Math.round(28 - 12 * d), Math.round(45 - 21 * d));
    }
  }

  const pad = maskable ? size * 0.16 : size * 0.08, span = size - pad * 2;
  const gx = (u) => pad + u * span, gy = (v) => pad + v * span, sw = Math.max(2, size * 0.018);

  for (const f of [0.25, 0.5, 0.75]) {
    drawLine(gx(f), gy(0.08), gx(f), gy(0.92), 1, [27, 42, 64]);
    drawLine(gx(0.08), gy(f), gx(0.92), gy(f), 1, [27, 42, 64]);
  }
  if (!maskable) {
    drawLine(gx(0), gy(0), gx(1), gy(0), sw * 0.7, [56, 189, 248]);
    drawLine(gx(0), gy(1), gx(1), gy(1), sw * 0.7, [56, 189, 248]);
    drawLine(gx(0), gy(0), gx(0), gy(1), sw * 0.7, [56, 189, 248]);
    drawLine(gx(1), gy(0), gx(1), gy(1), sw * 0.7, [56, 189, 248]);
  }
  drawLine(gx(0.64), gy(0.14), gx(0.64), gy(0.84), Math.max(1.5, sw * 0.45), [42, 100, 140]);
  drawLine(gx(0.10), gy(0.66), gx(0.64), gy(0.51), sw * 0.85, [245, 158, 11]);
  drawLine(gx(0.64), gy(0.51), gx(0.88), gy(0.43), sw * 0.85, [245, 158, 11]);

  const brti = [[0.10, 0.72], [0.26, 0.62], [0.39, 0.67], [0.52, 0.46], [0.64, 0.40]];
  for (let i = 1; i < brti.length; i++)
    drawLine(gx(brti[i - 1][0]), gy(brti[i - 1][1]), gx(brti[i][0]), gy(brti[i][1]), sw * 1.5, [56, 189, 248]);
  drawLine(gx(0.64), gy(0.40), gx(0.88), gy(0.24), sw * 1.35, [16, 185, 129]);
  drawCircle(gx(0.64), gy(0.40), sw * 1.55, [56, 189, 248]);
  drawCircle(gx(0.64), gy(0.40), sw * 0.75, [240, 249, 255]);
  drawCircle(gx(0.88), gy(0.24), sw * 1.35, [16, 185, 129]);

  drawRect(gx(0.12), gy(0.78), gx(0.20), gy(0.88), [16, 185, 129]);
  drawRect(gx(0.24), gy(0.71), gx(0.32), gy(0.88), [56, 189, 248]);
  drawRect(gx(0.36), gy(0.80), gx(0.44), gy(0.88), [245, 158, 11]);
  drawRect(gx(0.48), gy(0.83), gx(0.56), gy(0.88), [244, 63, 94]);

  return encodePng(size, buf);
}

fs.mkdirSync(path.resolve('icons'), { recursive: true });
fs.writeFileSync('icons/icon-180.png', renderIcon(180, false));
fs.writeFileSync('icons/icon-192.png', renderIcon(192, false));
fs.writeFileSync('icons/icon-512.png', renderIcon(512, false));
fs.writeFileSync('icons/icon-maskable-512.png', renderIcon(512, true));
console.log('Generated all 4 PNG icons in icons/');
