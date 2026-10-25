'use strict';
/**
 * 极简只读 SQLite 解析 —— 只为读别的浏览器（Brave/Chrome/Edge）的 Login Data 与 History。
 * 项目不新增运行时依赖，Electron 33 的 Node 也没有 node:sqlite，所以按官方文件格式手写的只读子集：
 * 文件头 → sqlite_master（page 1 那棵树）→ 目标表的 b-tree（叶子页 + 内部页 + 溢出页）。
 * 只支持「整页读取、按表名取全部行」，不支持索引、WAL、事务。写入一律拒绝。
 */

const fs = require('fs');

const SQLITE_MAGIC = 'SQLite format 3';

function open(file) {
  const buf = fs.readFileSync(file);
  if (buf.subarray(0, 15).toString('latin1') !== SQLITE_MAGIC) {
    throw new Error('不是 SQLite 文件（可能被别的浏览器以其他格式保存）');
  }
  let pageSize = buf.readUInt16BE(16);
  if (pageSize === 1) pageSize = 65536;
  const reserved = buf.readUInt8(20);
  if (buf.readUInt8(19) !== 1) throw new Error('不支持文本主键排序规则，读不了这个库');
  return { file, buf, pageSize, usable: pageSize - reserved };
}

function readVarint(buf, off) {
  let v = 0n;
  for (let i = 0; i < 8; i++) {
    const b = buf[off + i];
    v = (v << 7n) | BigInt(b & 0x7f);
    if (!(b & 0x80)) return { value: v, size: i + 1 };
  }
  const b = buf[off + 8];
  v = (v << 7n) | BigInt(b & 0x7f); // 第 9 字节只用低 7 位，最高位是符号；本项目的列用不到那部分
  return { value: v, size: 9 };
}

function readValue(buf, off, serialBig) {
  const serial = Number(serialBig);
  switch (serial) {
    case 0: return { v: null, size: 0 };
    case 1: return { v: buf.readInt8(off), size: 1 };
    case 2: return { v: buf.readInt16BE(off), size: 2 };
    case 3: return { v: (buf.readUIntBE(off, 3) << 8) >> 8, size: 3 };
    case 4: return { v: buf.readInt32BE(off), size: 4 };
    case 5: {
      const x = buf.readBigInt64BE(off) >> 16n; // 48 位有符号整数
      return { v: Number(x & (1n << 47n) ? x - (1n << 48n) : x), size: 6 };
    }
    case 6: return { v: Number(buf.readBigInt64BE(off)), size: 8 };
    case 7: return { v: buf.readDoubleBE(off), size: 8 };
    case 8: return { v: 0, size: 0 };
    case 9: return { v: 1, size: 0 };
    default: {
      const blob = serial % 2 === 0; // 偶数≥12 是 BLOB，奇数≥13 是 TEXT
      const len = blob ? (serial - 12) / 2 : (serial - 13) / 2;
      const slice = buf.subarray(off, off + len);
      return { v: blob ? Buffer.from(slice) : slice.toString('utf8'), size: len };
    }
  }
}

function readRecord(buf, off) {
  const h = readVarint(buf, off);
  const headerSize = Number(h.value);
  let p = off + h.size;
  const end = off + headerSize;
  const serials = [];
  while (p < end) {
    const s = readVarint(buf, p);
    serials.push(s.value);
    p += s.size;
  }
  const out = [];
  let vp = end;
  for (const s of serials) {
    const { v, size } = readValue(buf, vp, s);
    out.push(v);
    vp += size;
  }
  return out;
}

/** 超过单页容量的列（长 sql、大 blob）串在溢出页链表上 */
function readPayload(buf, usable, start, localLen, total) {
  const parts = [buf.subarray(start, start + localLen)];
  let remain = total - localLen;
  let at = start + localLen;
  while (remain > 0 && at + 4 <= buf.length) {
    const next = buf.readUInt32BE(at);
    const from = at + 4;
    const take = Math.min(usable - 4, remain);
    parts.push(buf.subarray(from, from + take));
    remain -= take;
    at = (next - 1) * usable;
  }
  return Buffer.concat(parts);
}

function walk(buf, usable, pageNum, onRow, depth = 0) {
  if (depth > 64 || pageNum < 1) return;
  const base = (pageNum - 1) * usable;
  if (base + 8 > buf.length) return;
  const hdr = base + (pageNum === 1 ? 100 : 0);
  const type = buf.readUInt8(hdr);
  const nCells = buf.readUInt16BE(hdr + 3);
  const maxLocal = Math.floor(((usable - 12) * 64) / 255) - 23;
  const minLocal = Math.floor(((usable - 12) * 32) / 255) - 23;

  if (type === 0x0d) { // 表叶子页：单元 = 载荷长度 + rowid + 记录
    for (let i = 0; i < nCells; i++) {
      let p = base + buf.readUInt16BE(hdr + 8 + i * 2);
      const pl = readVarint(buf, p); p += pl.size;
      p += readVarint(buf, p).size;
      const total = Number(pl.value);
      const payload = total <= maxLocal
        ? buf.subarray(p, p + total)
        : readPayload(buf, usable, p, Math.min(minLocal + ((total - minLocal) % (usable - 4)), total), total);
      onRow(readRecord(payload, 0));
    }
  } else if (type === 0x05) { // 表内部页：最右子页指针在 hdr+8，单元指针数组从 hdr+12 起
    const right = buf.readUInt32BE(hdr + 8);
    for (let i = 0; i < nCells; i++) {
      const p = base + buf.readUInt16BE(hdr + 12 + i * 2);
      walk(buf, usable, buf.readUInt32BE(p), onRow, depth + 1);
    }
    walk(buf, usable, right, onRow, depth + 1);
  }
}

/** sqlite_master 不在自己里面，直接走 page 1 那棵树 */
function readMaster(db) {
  const rows = [];
  walk(db.buf, db.usable, 1, (r) => {
    if (r.length === 5) rows.push({ type: r[0], name: r[1], tbl_name: r[2], rootpage: r[3], sql: r[4] });
  });
  return rows;
}

/** 建表语句里的列名：按顶层逗号切，丢掉表级约束（UNIQUE(...) 这类内部也有逗号） */
function columnNames(sql) {
  const open = (sql || '').indexOf('(');
  if (open < 0) return [];
  const inner = sql.slice(open + 1, sql.lastIndexOf(')'));
  const parts = [];
  let depth = 0, quote = null, cur = '';
  for (const ch of inner) {
    if (quote) { cur += ch; if (ch === quote) quote = null; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; cur += ch; continue; }
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur);
  return parts.map((s) => s.trim()).filter(Boolean)
    .filter((s) => !/^(primary|unique|foreign|check|constraint)\b/i.test(s))
    .map((s) => s.split(/[\s(]/)[0].replace(/^["`']|["`']$/g, ''));
}

function readTable(db, table) {
  const entry = readMaster(db).find((r) => r.type === 'table' && r.name === table);
  if (!entry) throw new Error(`库里没有表 ${table}`);
  const cols = columnNames(String(entry.sql));
  const rows = [];
  walk(db.buf, db.usable, entry.rootpage, (rec) => {
    const o = {};
    const names = cols.length === rec.length ? cols : rec.map((_, i) => `c${i}`);
    names.forEach((c, i) => { o[c] = rec[i]; });
    rows.push(o);
  });
  return rows;
}

function tableNames(db) {
  return readMaster(db).filter((r) => r.type === 'table').map((r) => r.name);
}

module.exports = { open, readTable, readMaster, tableNames };
