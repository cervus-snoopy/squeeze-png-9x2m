// png-squeeze-01-run-20261127: lossless PNG re-encoder.
// One program, Node 22, no installs: decodes each 1280x720 RGBA screenshot, picks the
// smallest exact form (palette / grey / RGB / RGBA, tRNS key where it applies), chooses
// per-row PNG filters, and writes it with its own optimal-parsing DEFLATE (zopfli-style:
// hash-chain LZ77, dynamic-programming parse, length-limited dynamic Huffman, block
// splitting, cost-refinement iterations). Deterministic: no clock, no randomness.
import { deflateSync, inflateSync } from 'node:zlib';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------- CRC-32 (PNG) and Adler-32 (zlib) ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(b, s = 0, e = b.length) {
  let c = -1;
  for (let i = s; i < e; i++) c = CRC_TABLE[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function adler32(b) {
  let a = 1, c = 0;
  for (let i = 0; i < b.length;) {
    const end = Math.min(b.length, i + 5552);
    for (; i < end; i++) { a += b[i]; c += a; }
    a %= 65521; c %= 65521;
  }
  return ((c << 16) | a) >>> 0;
}
function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}
function ihdr(w, h, ct) {
  const d = new Uint8Array(13);
  const dv = new DataView(d.buffer);
  dv.setUint32(0, w); dv.setUint32(4, h);
  d[8] = 8; d[9] = ct;
  return chunk('IHDR', d);
}
function paeth(a, b, c) {
  const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

// ---------- PNG decode (input is a stored RGBA PNG; handle all filters) ----------
function decodePng(u8) {
  const buf = Buffer.from(u8);
  if (buf[0] !== 137 || buf[1] !== 80) throw new Error('bad PNG signature');
  let p = 8, w = 0, h = 0, ct = 6;
  const idat = [];
  while (p < buf.length) {
    const len = buf.readUInt32BE(p);
    const type = buf.toString('ascii', p + 4, p + 8);
    if (type === 'IHDR') { w = buf.readUInt32BE(p + 8); h = buf.readUInt32BE(p + 12); ct = buf[p + 17]; }
    if (type === 'IDAT') idat.push(buf.subarray(p + 8, p + 8 + len));
    p += 12 + len;
  }
  if (ct !== 6) throw new Error('expected colour type 6 input');
  const raw = inflateSync(Buffer.concat(idat));
  const stride = w * 4;
  const rgba = new Uint8Array(w * h * 4);
  let src = 0;
  for (let y = 0; y < h; y++) {
    const f = raw[src++];
    const row = raw.subarray(src, src + stride); src += stride;
    const prev = y ? rgba.subarray((y - 1) * w * 4, y * w * 4) : null;
    const dst = rgba.subarray(y * w * 4, (y + 1) * w * 4);
    for (let x = 0; x < w; x++) for (let c = 0; c < 4; c++) {
      const i = x * 4 + c;
      let v = row[i];
      const a = x - 1 >= 0 ? dst[i - 4] : 0;
      const b = prev ? prev[i] : 0;
      const cc = x - 1 >= 0 && prev ? prev[i - 4] : 0;
      if (f === 1) v = (v + a) & 255;
      else if (f === 2) v = (v + b) & 255;
      else if (f === 3) v = (v + ((a + b) >> 1)) & 255;
      else if (f === 4) v = (v + paeth(a, b, c)) & 255;
      dst[i] = v;
    }
  }
  return { rgba, w, h };
}

// ---------- Image analysis: grey / opaque / colours (<=256) / tRNS key ----------
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0; i < n; i++) {
    const d = i * 4;
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  // Little-endian word: R | G<<8 | B<<16 | A<<24, so bytes are [R, G, B, A].
  const colours = many ? null : [...counts.entries()].map(([word, count]) => ({
    rgba: [word & 255, (word >>> 8) & 255, (word >>> 16) & 255, (word >>> 24) & 255],
    word, count,
  }));
  return { opaque, grey, colours };
}

// One fully transparent value (grey or RGB) every non-opaque pixel shares, used by no
// opaque pixel: the image can drop its alpha channel and key that value with tRNS.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

// Palette entries: transparent ones first (by alpha), then by `order`:
// 'count' (most frequent first), 'luminance', or 'nearest' (greedy nearest-neighbour
// walk in RGB space from the most frequent colour, so neighbours get close indices).
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  let entries;
  if (order === 'nearest') {
    const byCount = [...colours].sort((x, y) => y.count - x.count || x.word - y.word);
    const transparent = byCount.filter((c) => c.rgba[3] !== 255).sort((x, y) => x.rgba[3] - y.rgba[3]);
    const opaque = byCount.filter((c) => c.rgba[3] === 255);
    entries = [...transparent];
    const rest = [...opaque];
    if (rest.length) {
      let cur = rest.shift();
      entries.push(cur);
      while (rest.length) {
        let bi = 0, bd = Infinity;
        for (let j = 0; j < rest.length; j++) {
          const dr = rest[j].rgba[0] - cur.rgba[0], dg = rest[j].rgba[1] - cur.rgba[1], db = rest[j].rgba[2] - cur.rgba[2];
          const d = dr * dr + dg * dg + db * db;
          if (d < bd) { bd = d; bi = j; }
        }
        cur = rest.splice(bi, 1)[0];
        entries.push(cur);
      }
    }
  } else {
    entries = [...colours].sort((x, y) => {
      const ta = x.rgba[3] === 255 ? 1 : 0, tb = y.rgba[3] === 255 ? 1 : 0;
      if (ta !== tb) return ta - tb;
      if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
      if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
      return y.count - x.count || x.word - y.word;
    });
  }
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

// Every exact form the image can take, each with the filter choices to try.
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', [0]],
      ['luminance', [0, 'minsum', 'brute']],
      ['nearest', [0, 'minsum']],
    ]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters, order });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  forms.push({
    colourType: ct, bpp: { 0: 1, 2: 3, 4: 2, 6: 4 }[ct],
    samples: samplesOf(rgba, ct), plte: null, trns,
    filters: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'], order: 'channels',
  });
  return forms;
}
function chunkBytes(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

// ---------- PNG row filters ----------
function filterRowInto(f, cur, prev, bpp, out) {
  for (let x = 0; x < cur.length; x++) {
    const a = x >= bpp ? cur[x - bpp] : 0;
    const b = prev ? prev[x] : 0;
    const c = prev && x >= bpp ? prev[x - bpp] : 0;
    if (f === 0) out[x] = cur[x];
    else if (f === 1) out[x] = (cur[x] - a) & 255;
    else if (f === 2) out[x] = (cur[x] - b) & 255;
    else if (f === 3) out[x] = (cur[x] - ((a + b) >> 1)) & 255;
    else out[x] = (cur[x] - paeth(a, b, c)) & 255;
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}

// Filter the samples: `choice` is a fixed filter 0-4 for every row, or 'minsum'
// (PNG spec 12.8 minimum-sum heuristic), 'pairs' (fewest distinct byte pairs), or
// 'brute' (each filter actually compressed with zlib level 4 over the previous 32 KiB
// as dictionary, smallest kept). `litCost` (Uint16Array of literal code lengths, or
// null) re-picks each row by the sum of its filtered bytes' literal costs instead.
function filtered(samples, w, h, bpp, choice, litCost = null) {
  const stride = w * bpp;
  const raw = new Uint8Array(h * (stride + 1));
  const trial = [new Uint8Array(stride), new Uint8Array(stride), new Uint8Array(stride), new Uint8Array(stride), new Uint8Array(stride)];
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < h; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRowInto(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - 32768), at);
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRowInto(t, cur, prev, bpp, trial[t]);
      let cost;
      if (litCost !== null) {
        cost = 0;
        const tb = trial[t];
        for (let i = 0; i < tb.length; i++) cost += litCost[tb[i]];
      } else if (choice === 'minsum') cost = signedSum(trial[t]);
      else if (choice === 'pairs') cost = pairsOf(trial[t], seen, ++stamp);
      else {
        const rowBuf = Buffer.alloc(stride + 1);
        rowBuf[0] = t;
        Buffer.from(trial[t]).copy(rowBuf, 1);
        cost = before.length === 0
          ? deflateSync(rowBuf, { level: 4, memLevel: 9 }).length
          : deflateSync(rowBuf, { level: 4, memLevel: 9, dictionary: Buffer.from(before) }).length;
      }
      if (cost < best) { best = cost; type = t; }
    }
    raw[at] = type;
    filterRowInto(type, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
  }
  return raw;
}

// ---------- DEFLATE: optimal-parsing compressor (zopfli-style, written from scratch) ----------
// Length codes: [base, extra bits] for codes 257..285.
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
// Distance codes: [base, extra bits] for codes 0..29.
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
function lenCode(len) {
  for (let c = 28; c >= 0; c--) if (len >= LEN_BASE[c]) return c;
  return 0;
}
function distCode(d) {
  for (let c = 29; c >= 0; c--) if (d >= DIST_BASE[c]) return c;
  return 0;
}
// Fixed-Huffman code lengths (RFC 1951).
const FIXED_LIT_LEN = (() => {
  const a = new Uint8Array(288);
  for (let i = 0; i < 144; i++) a[i] = 8;
  for (let i = 144; i < 256; i++) a[i] = 9;
  for (let i = 256; i < 280; i++) a[i] = 7;
  for (let i = 280; i < 288; i++) a[i] = 8;
  return a;
})();
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);

// Length-limited Huffman code lengths from frequencies (max 15 bits). Falls back to
// null when the tree would need longer codes (caller then uses fixed Huffman).
function buildLengths(freq, maxBits = 15) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  let used = 0;
  for (let i = 0; i < n; i++) if (freq[i] > 0) used++;
  if (used === 0) return lengths;
  if (used === 1) {
    for (let i = 0; i < n; i++) if (freq[i] > 0) lengths[i] = 1;
    return lengths;
  }
  // Heap of [freq, symbol] (leaves) and combined nodes (symbol -1).
  const heap = [];
  const push = (node) => {
    heap.push(node);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p].f <= heap[i].f) break;
      [heap[p], heap[i]] = [heap[i], heap[p]];
      i = p;
    }
  };
  const pop = () => {
    const top = heap[0], last = heap.pop();
    if (heap.length) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1, r = l + 1;
        let m = i;
        if (l < heap.length && heap[l].f < heap[m].f) m = l;
        if (r < heap.length && heap[r].f < heap[m].f) m = r;
        if (m === i) break;
        [heap[m], heap[i]] = [heap[i], heap[m]];
        i = m;
      }
    }
    return top;
  };
  for (let i = 0; i < n; i++) if (freq[i] > 0) push({ f: freq[i], sym: i, left: null, right: null });
  while (heap.length > 1) {
    const a = pop(), b = pop();
    push({ f: a.f + b.f, sym: -1, left: a, right: b });
  }
  const walk = (node, depth) => {
    if (node.sym >= 0) { lengths[node.sym] = depth; return; }
    walk(node.left, depth + 1);
    walk(node.right, depth + 1);
  };
  walk(heap[0], 0);
  let max = 0;
  for (let i = 0; i < n; i++) if (lengths[i] > max) max = lengths[i];
  if (max > maxBits) return null;
  return lengths;
}

// Canonical Huffman codes from code lengths.
function canonicalCodes(lengths) {
  const n = lengths.length;
  const codes = new Uint32Array(n);
  const blCount = new Uint32Array(16);
  for (let i = 0; i < n; i++) blCount[lengths[i]]++;
  blCount[0] = 0;
  const nextCode = new Uint32Array(16);
  let code = 0;
  for (let b = 1; b <= 15; b++) {
    code = (code + blCount[b - 1]) << 1;
    nextCode[b] = code;
  }
  for (let i = 0; i < n; i++) {
    const l = lengths[i];
    if (l !== 0) codes[i] = nextCode[l]++;
  }
  return codes;
}

// Bit writer, LSB-first.
class BitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; }
  writeBits(value, len) {
    this.acc |= (value & ((1 << len) - 1)) << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  writeCode(code, len) {
    // Huffman codes are emitted most-significant-bit first, but this writer packs
    // least-significant-bit first, so reverse the code's bits before writing.
    let rev = 0;
    for (let i = 0; i < len; i++) rev = (rev << 1) | ((code >> i) & 1);
    this.writeBits(rev, len);
  }
  align() {
    if (this.nbits > 0) { this.bytes.push(this.acc & 0xff); this.acc = 0; this.nbits = 0; }
  }
  finish() { this.align(); return new Uint8Array(this.bytes); }
  bitLength() { return this.bytes.length * 8 + this.nbits; }
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
function writeDynamicHeader(bw, litLen, distLen) {
  let hlit = 288;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const all = new Uint8Array(hlit + hdist);
  all.set(litLen.subarray(0, hlit));
  all.set(distLen.subarray(0, hdist), hlit);
  // RLE-encode the code lengths: [symbol, extra value, extra bits].
  const items = [];
  let idx = 0;
  while (idx < all.length) {
    const v = all[idx];
    let run = 1;
    while (idx + run < all.length && all[idx + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); items.push([18, take - 11, 7]); r -= take; }
      if (r >= 3) { items.push([17, r - 3, 3]); r = 0; }
      while (r > 0) { items.push([0, 0, 0]); r--; }
    } else {
      items.push([v, 0, 0]);
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); items.push([16, take - 3, 2]); r -= take; }
      while (r > 0) { items.push([v, 0, 0]); r--; }
    }
    idx += run;
  }
  // Code-length code lengths (max 7 bits).
  const clFreq = new Uint32Array(19);
  for (const [sym] of items) clFreq[sym]++;
  let clLen = buildLengths(clFreq, 7);
  if (clLen === null) {
    // Fallback: complete code with the shortest lengths on the most frequent symbols.
    const used = [];
    for (let i = 0; i < 19; i++) if (clFreq[i] > 0) used.push(i);
    used.sort((a, b) => clFreq[b] - clFreq[a]);
    const k = used.length;
    const m = Math.floor(Math.log2(k));
    const shortCount = (1 << (m + 1)) - k;
    clLen = new Uint8Array(19);
    for (let i = 0; i < k; i++) clLen[used[i]] = i < shortCount ? m : m + 1;
  }
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  bw.writeBits(hlit - 257, 5);
  bw.writeBits(hdist - 1, 5);
  bw.writeBits(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) bw.writeBits(clLen[CL_ORDER[i]], 3);
  const clCodes = canonicalCodes(clLen);
  for (const [sym, extra, ebits] of items) {
    bw.writeCode(clCodes[sym], clLen[sym]);
    if (ebits > 0) bw.writeBits(extra, ebits);
  }
}

// ---------- LZ77 matcher: hash chains over a 32 KiB window ----------
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
const MAX_CHAIN = 48;
const MAX_MATCH = 258;

function findMatches(data, n) {
  const bestLen = new Uint16Array(n);
  const bestDist = new Uint16Array(n);
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    if (i + 3 > n) { prev[i] = -1; continue; }
    const h = (((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & HASH_MASK);
    let best = 0, bd = 0;
    let cand = head[h];
    let chain = 0;
    while (cand >= 0 && i - cand <= 32768 && chain < MAX_CHAIN) {
      chain++;
      // A candidate can only beat the current best if it matches the byte just
      // past it; check that (and the first byte) before the full comparison.
      if (data[cand] === data[i] && data[cand + best] === data[i + best]) {
        let len = 0;
        const maxLen = Math.min(MAX_MATCH, n - i);
        while (len < maxLen && data[cand + len] === data[i + len]) len++;
        if (len > best && len >= 3) { best = len; bd = i - cand; if (len >= 258) break; }
      }
      cand = prev[cand];
    }
    bestLen[i] = best;
    bestDist[i] = bd;
    prev[i] = head[h];
    head[h] = i;
  }
  return { bestLen, bestDist };
}

// ---------- Optimal parse (dynamic programming) ----------
// Candidate match lengths for a longest match of length L: the longest itself, one
// shorter, every short length (fine landing), and the top of every length-code
// range below L (the most bytes for each bit cost). Trying all lengths 3..L costs
// ~5x the time for ~1% more bytes; this set keeps ~90% of that gain. Cached per L.
const LENS_TOPS = [3, 4, 5, 6, 7, 8, 9, 10, 12, 14, 16, 18, 22, 26, 30, 34, 42, 50, 58, 66, 82, 98, 114, 130, 162, 194, 226, 257, 258];
const LENS_CACHE = (() => {
  const cache = [];
  for (let L = 0; L <= 258; L++) {
    if (L < 3) { cache.push([]); continue; }
    const seen = new Set();
    const lens = [];
    const add = (v) => { if (v >= 3 && v <= L && !seen.has(v)) { seen.add(v); lens.push(v); } };
    add(L); add(L - 1);
    for (let k = 3; k <= Math.min(L, 10); k++) add(k);
    for (const t of LENS_TOPS) add(t);
    lens.sort((a, b) => b - a);
    cache.push(lens);
  }
  return cache;
})();
// Length code / distance code for every length / distance (precomputed).
const LEN_CODE_BY_LEN = (() => {
  const a = new Uint8Array(259);
  for (let len = 3; len <= 258; len++) a[len] = lenCode(len);
  return a;
})();
const DIST_CODE_BY_DIST = (() => {
  const a = new Uint8Array(32769);
  for (let d = 1; d <= 32768; d++) a[d] = distCode(d);
  return a;
})();

function optimalParse(data, bestLen, bestDist, litCost, lenCost, distCost, reduced) {
  const n = data.length;
  const cost = new Float64Array(n + 1).fill(Infinity);
  const choiceLen = new Uint16Array(n + 1);
  const choiceDist = new Uint16Array(n + 1);
  cost[0] = 0;
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    if (ci === Infinity) continue;
    // Literal.
    const lc = ci + litCost[data[i]];
    if (lc < cost[i + 1]) { cost[i + 1] = lc; choiceLen[i + 1] = 0; }
    // Match: try the candidate lengths for the longest match here.
    const L = bestLen[i];
    if (L >= 3) {
      const D = bestDist[i];
      const dc = distCost[D];
      if (reduced) {
        const lens = LENS_CACHE[L];
        for (let j = 0; j < lens.length; j++) {
          const len = lens[j];
          const nc = ci + lenCost[len] + dc;
          if (nc < cost[i + len]) { cost[i + len] = nc; choiceLen[i + len] = len; choiceDist[i + len] = D; }
        }
      } else {
        const nc = ci + lenCost[L] + dc;
        if (nc < cost[i + L]) { cost[i + L] = nc; choiceLen[i + L] = L; choiceDist[i + L] = D; }
        if (L >= 4) {
          const nc2 = ci + lenCost[L - 1] + dc;
          if (nc2 < cost[i + L - 1]) { cost[i + L - 1] = nc2; choiceLen[i + L - 1] = L - 1; choiceDist[i + L - 1] = D; }
        }
        const nc3 = ci + lenCost[3] + dc;
        if (nc3 < cost[i + 3]) { cost[i + 3] = nc3; choiceLen[i + 3] = 3; choiceDist[i + 3] = D; }
      }
    }
  }
  // Backtrack into ops: [isMatch, value, dist].
  const ops = [];
  let i = n;
  while (i > 0) {
    const len = choiceLen[i];
    if (len === 0) { ops.push([0, data[i - 1], 0]); i--; }
    else { ops.push([1, len, choiceDist[i]]); i -= len; }
  }
  ops.reverse();
  return { ops, cost: cost[n] };
}

function freqsOf(ops) {
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  for (const [isMatch, v, d] of ops) {
    if (!isMatch) litFreq[v]++;
    else {
      litFreq[257 + LEN_CODE_BY_LEN[v]]++;
      distFreq[DIST_CODE_BY_DIST[d]]++;
    }
  }
  litFreq[256]++; // end of block
  return { litFreq, distFreq };
}

function costsFromLengths(litLen, distLen) {
  // Symbols the previous parse never used have length 0; they must NOT cost 0
  // (the DP would then emit them for free and the real encode would pay 8-11
  // bits each). Default them to their fixed-Huffman length instead.
  const litCost = new Float64Array(288);
  for (let i = 0; i < 288; i++) litCost[i] = litLen[i] || FIXED_LIT_LEN[i];
  const lenCost = new Float64Array(259);
  for (let len = 3; len <= 258; len++) {
    const c = LEN_CODE_BY_LEN[len];
    lenCost[len] = (litLen[257 + c] || FIXED_LIT_LEN[257 + c]) + LEN_EXTRA[c];
  }
  const distCost = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) {
    const c = DIST_CODE_BY_DIST[d];
    distCost[d] = (distLen[c] || FIXED_DIST_LEN[c]) + DIST_EXTRA[c];
  }
  return { litCost, lenCost, distCost };
}

function fixedCosts() {
  return costsFromLengths(FIXED_LIT_LEN, FIXED_DIST_LEN);
}

// Encode one block's ops with the given code lengths; returns the bit count.
function encodeBlock(bw, bfinal, ops, litLen, distLen, useFixed) {
  const ll = useFixed ? FIXED_LIT_LEN : litLen;
  const dl = useFixed ? FIXED_DIST_LEN : distLen;
  const lc = canonicalCodes(ll);
  const dc = canonicalCodes(dl);
  bw.writeBits(bfinal, 1);
  if (useFixed) bw.writeBits(1, 2);
  else {
    bw.writeBits(2, 2);
    writeDynamicHeader(bw, litLen, distLen);
  }
  for (const [isMatch, v, d] of ops) {
    if (!isMatch) bw.writeCode(lc[v], ll[v]);
    else {
      const lcIdx = LEN_CODE_BY_LEN[v];
      bw.writeCode(lc[257 + lcIdx], ll[257 + lcIdx]);
      if (LEN_EXTRA[lcIdx]) bw.writeBits(v - LEN_BASE[lcIdx], LEN_EXTRA[lcIdx]);
      const dcIdx = DIST_CODE_BY_DIST[d];
      bw.writeCode(dc[dcIdx], dl[dcIdx]);
      if (DIST_EXTRA[dcIdx]) bw.writeBits(d - DIST_BASE[dcIdx], DIST_EXTRA[dcIdx]);
    }
  }
  bw.writeCode(lc[256], ll[256]);
}

// Encode one block of filtered data into the shared bit writer.
// `passes`: 1 = one DP pass; 2 = a second DP pass with the dynamic costs learned
// from the first. `report` receives the first block's literal/distance code
// lengths (used to re-pick row filters by literal cost and to seed the next
// parse). `reduced` uses the wider candidate-length set in the DP. `initCosts`
// seeds the first DP pass (fixed costs when null).
function compressBlock(bw, bfinal, data, passes, report, reduced, initCosts) {
  const n = data.length;
  if (n === 0) return;
  const { bestLen, bestDist } = findMatches(data, n);
  // Pass 1: fast length set (its ops only seed the costs for pass 2).
  let { litCost, lenCost, distCost } = initCosts || fixedCosts();
  let { ops } = optimalParse(data, bestLen, bestDist, litCost, lenCost, distCost, passes >= 2 ? false : reduced);
  // Pass 2: dynamic costs from pass 1, wide length set.
  let { litFreq, distFreq } = freqsOf(ops);
  let litLen = buildLengths(litFreq);
  let distLen = buildLengths(distFreq);
  if (passes >= 2 && litLen !== null && distLen !== null) {
    ({ litCost, lenCost, distCost } = costsFromLengths(litLen, distLen));
    ({ ops } = optimalParse(data, bestLen, bestDist, litCost, lenCost, distCost, reduced));
    ({ litFreq, distFreq } = freqsOf(ops));
    litLen = buildLengths(litFreq);
    distLen = buildLengths(distFreq);
  }
  if (litLen === null || distLen === null) { litLen = FIXED_LIT_LEN; distLen = FIXED_DIST_LEN; }
  if (report && report.litLen === undefined) { report.litLen = litLen; report.distLen = distLen; }
  // Measure dynamic vs fixed; encode the smaller.
  const countBits = (ll, dl) => {
    let bits = 0;
    for (const [isMatch, v, d] of ops) {
      if (!isMatch) bits += ll[v];
      else {
        const c = LEN_CODE_BY_LEN[v];
        bits += ll[257 + c] + LEN_EXTRA[c];
        const dc = DIST_CODE_BY_DIST[d];
        bits += dl[dc] + DIST_EXTRA[dc];
      }
    }
    bits += ll[256];
    return bits;
  };
  // Dynamic header cost estimate: ~ (HLIT+HDIST header) + code-length codes.
  let dynHeaderBits = 14 + 3 * 19;
  {
    let hlit = 288;
    while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
    let hdist = 30;
    while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
    dynHeaderBits += (hlit + hdist) * 4; // rough: RLE'd lengths average ~4 bits each
  }
  const dynBits = countBits(litLen, distLen) + dynHeaderBits;
  const fixBits = countBits(FIXED_LIT_LEN, FIXED_DIST_LEN);
  const useFixed = fixBits <= dynBits;
  encodeBlock(bw, bfinal, ops, litLen, distLen, useFixed);
}

// Whole zlib stream body of the filtered data, split into blocks sharing one bit writer.
const BLOCK_SIZE = 262144;
function deflateOptimal(data, passes = 2, report = null, reduced = false, initCosts = null) {
  const bw = new BitWriter();
  let pos = 0;
  if (data.length === 0) {
    // One empty fixed block.
    bw.writeBits(1, 1);
    bw.writeBits(1, 2);
    bw.writeCode(0, 7); // end of block, fixed code 256 = 7 bits of 0
  } else {
    while (pos < data.length) {
      const end = Math.min(data.length, pos + BLOCK_SIZE);
      compressBlock(bw, end === data.length ? 1 : 0, data.subarray(pos, end), passes, report, reduced, initCosts);
      pos = end;
    }
  }
  return bw.finish();
}

// ---------- zlib stream + PNG writer ----------
function zlibStream(data, passes = 2, report = null, reduced = false, initCosts = null) {
  const def = deflateOptimal(data, passes, report, reduced, initCosts);
  const out = Buffer.alloc(2 + def.length + 4);
  out[0] = 0x78; out[1] = 0x9c;
  Buffer.from(def).copy(out, 2);
  out.writeUInt32BE(adler32(data), 2 + def.length);
  return out;
}
function pngChunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  Buffer.from(data).copy(out, 8);
  out.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'ascii'), Buffer.from(data)])), 8 + data.length);
  return out;
}
function writePNG(path, w, h, form, idat) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = form.colourType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // not interlaced
  const parts = [
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), // PNG signature
    pngChunk('IHDR', ihdr),
  ];
  if (form.plte) parts.push(pngChunk('PLTE', form.plte));
  if (form.trns) parts.push(pngChunk('tRNS', form.trns));
  parts.push(pngChunk('IDAT', idat));
  parts.push(pngChunk('IEND', new Uint8Array(0)));
  writeFileSync(path, Buffer.concat(parts));
}

// ---------- Encode one instance ----------
// Screen every (form, filter) by zlib-9, like the reference's screen — including
// the fixed filters: unfiltered (0) often wins outright on screenshots, where
// filtering would break the long runs the matcher uses. Then a strong optimal
// parse (2 passes, wide length set) of the winner. The parse, not the screen,
// is the final word, so the screen's job is only to nominate the winner.
function encodeInstance(inputPath, outputPath) {
  const { w, h, rgba } = decodePng(readFileSync(inputPath));
  const forms = formsOf(rgba);
  let bestForm = null, bestRaw = null, bestZ = Infinity;
  for (const form of forms) {
    for (const choice of form.filters) {
      const raw = filtered(form.samples, w, h, form.bpp, choice);
      const z = deflateSync(raw, { level: 9, memLevel: 9 }).length + chunkBytes(form);
      if (z < bestZ) { bestZ = z; bestForm = form; bestRaw = raw; }
    }
  }
  const form = bestForm;
  const idat = zlibStream(bestRaw, 2, null, true);
  writePNG(outputPath, w, h, form, idat);
  return { bytes: idat.length + 8 + 12 + chunkBytes(form) + 25 + 12, colourType: form.colourType, order: form.order || 'channels', w, h };
}

// ---------- main ----------
const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(INPUT_DIR).sort()) {
  const inPath = join(INPUT_DIR, id, 'image.png');
  if (!existsSync(inPath)) continue;
  const outDir = join(OUTPUT_DIR, id);
  mkdirSync(outDir, { recursive: true });
  const r = encodeInstance(inPath, join(outDir, 'image.png'));
  console.log(`${id}: ${r.bytes} bytes, colour type ${r.colourType}, form ${r.order}`);
}
