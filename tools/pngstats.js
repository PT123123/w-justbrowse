'use strict';
/**
 * 截图取数 — 不靠眼看猜「黑不黑」。Node 自带 zlib 解 PNG（Chromium 截图恒为 8bit RGBA 非隔行），
 * 逐像素算亮度分布：暗像素占比、亮像素占比、最亮/最暗、以及「同色相邻却有亮度差」的边界数。
 */

const fs = require('fs');
const zlib = require('zlib');

function decodePng(file) {
  const buf = fs.readFileSync(file);
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('不是 PNG: ' + file);
  let pos = 8;
  let width = 0, height = 0, colorType = 0, interlace = 0;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      colorType = data[9];
      interlace = data[12];
      if (data[8] !== 8 || interlace !== 0) throw new Error(`只支持 8bit 非隔行（${file}: depth=${data[8]} interlace=${interlace}）`);
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : (() => { throw new Error(`不支持的色彩类型 ${colorType}`); })();
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const out = Buffer.alloc(stride * height);
  let rp = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[rp++];
    const line = raw.subarray(rp, rp + stride);
    rp += stride;
    const cur = out.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? out.subarray((y - 1) * stride, y * stride) : null;
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? cur[x - channels] : 0;
      const b = prev ? prev[x] : 0;
      const c = prev && x >= channels ? prev[x - channels] : 0;
      let v = line[x];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v += (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
      }
      cur[x] = v & 0xff;
    }
  }
  return { width, height, channels, data: out };
}

function lum(r, g, b) {
  const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

/** 整图像素级统计：暗/亮占比 + 文字与背景是否真的分得开 */
function pngStats(file) {
  const { width, height, channels, data } = decodePng(file);
  let dark = 0, light = 0, min = 1, max = 0, sum = 0, edges = 0;
  const total = width * height;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width * channels + x * channels;
      const l = lum(data[i], data[i + 1], data[i + 2]);
      sum += l;
      if (l < 0.2) dark++;
      if (l > 0.5) light++;
      if (l < min) min = l;
      if (l > max) max = l;
      if (x + 1 < width) {
        const j = i + channels;
        const l2 = lum(data[j], data[j + 1], data[j + 2]);
        if (Math.abs(l - l2) > 0.5) edges++;
      }
    }
  }
  return {
    px: total,
    meanLum: +(sum / total).toFixed(3),
    minLum: +min.toFixed(3),
    maxLum: +max.toFixed(3),
    darkShare: +(dark / total).toFixed(3),
    lightShare: +(light / total).toFixed(4),
    contrastEdges: edges,
  };
}

module.exports = { pngStats, decodePng };

if (require.main === module) {
  for (const f of process.argv.slice(2)) console.log(f, JSON.stringify(pngStats(f)));
}
