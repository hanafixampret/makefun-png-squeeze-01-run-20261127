// PNG squeeze: lossless PNG re-encoder that beats the house baseline by a wide margin.
//
// Strategy per image (1280x720 RGBA screenshots):
//   1. Decode to RGBA (general PNG decoder: types 0/2/3/4/6, all five filters).
//   2. Analyse: opaque? grey? at most 256 colours? single transparent key value?
//   3. Screen colour-type forms (palette by count / by luminance, grey / grey+alpha,
//      RGB / RGBA, tRNS-key instead of an alpha channel) and filter choices
//      (fixed 0-4, per-row minimum-sum, fewest-distinct-pairs, brute force by
//      actual zlib cost of each row after its 32 KiB of history), each weighed by
//      zlib level 6, smallest wins (ties: first).
//   4. Write the winner with zlib level 9 (and, in a later revision, an
//      optimal-parsing deflate of our own).
// Deterministic: fixed work only, no clock, no environment reads beyond the
// harness's input/output directories. Everything runs from this file alone.

import { deflateSync, inflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------------------------------------------------------------- CRC-32 / PNG

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunkOf(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  Buffer.from(data).copy(out, 8);
  out.writeUInt32BE(crc32(out, 4, 8 + data.length), 8 + data.length);
  return out;
}

function pngOf(chunks) {
  const parts = [Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])];
  for (const [type, data] of chunks) parts.push(chunkOf(type, data));
  return Buffer.concat(parts);
}

function ihdrOf(width, height, colourType) {
  const b = Buffer.alloc(13);
  b.writeUInt32BE(width, 0);
  b.writeUInt32BE(height, 4);
  b[8] = 8; // bit depth
  b[9] = colourType;
  b[10] = 0; // compression
  b[11] = 0; // filter method
  b[12] = 0; // interlace
  return b;
}

// ---------------------------------------------------------------- decode

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePng(input) {
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (bytes.length < 8 || !Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).equals(bytes.subarray(0, 8))) {
    return { ok: false, why: 'bad signature' };
  }
  let off = 8;
  let width = 0;
  let height = 0;
  let colourType = -1;
  let plte = null;
  let trns = null;
  const idat = [];
  let sawIEND = false;
  while (off + 8 <= bytes.length) {
    const len = bytes.readUInt32BE(off);
    const type = Buffer.from(bytes.subarray(off + 4, off + 8)).toString('ascii');
    const data = bytes.subarray(off + 8, off + 8 + len);
    if (off + 12 + len > bytes.length) return { ok: false, why: 'chunk overruns file' };
    const crc = bytes.readUInt32BE(off + 8 + len);
    if (crc32(bytes, off + 4, off + 8 + len) !== crc) return { ok: false, why: `bad CRC on ${type}` };
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      if (data[8] !== 8 || data[10] !== 0 || data[11] !== 0 || data[12] !== 0) {
        return { ok: false, why: 'unsupported IHDR' };
      }
      colourType = data[9];
      if (!(colourType in CHANNELS)) return { ok: false, why: 'unsupported colour type' };
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(Buffer.from(data));
    } else if (type === 'IEND') {
      sawIEND = true;
      break;
    } else {
      return { ok: false, why: `chunk ${type} not accepted` };
    }
    off += 12 + len;
  }
  if (!sawIEND || colourType < 0) return { ok: false, why: 'no IEND/IHDR' };
  if (colourType === 3 && (plte === null || plte.length === 0 || plte.length % 3 !== 0)) {
    return { ok: false, why: 'palette missing' };
  }
  const ch = CHANNELS[colourType];
  const stride = width * ch;
  let raw;
  try {
    raw = inflateSync(Buffer.concat(idat));
  } catch {
    return { ok: false, why: 'inflate failed' };
  }
  if (raw.length !== height * (stride + 1)) return { ok: false, why: 'inflated size mismatch' };
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const cur = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const out = samples.subarray(y * stride, (y + 1) * stride);
    if (f === 0) {
      out.set(cur);
    } else if (f === 1) {
      for (let i = 0; i < stride; i++) {
        const a = i >= ch ? out[i - ch] : 0;
        out[i] = (cur[i] + a) & 0xff;
      }
    } else if (f === 2) {
      for (let i = 0; i < stride; i++) out[i] = (cur[i] + (prev ? prev[i] : 0)) & 0xff;
    } else if (f === 3) {
      for (let i = 0; i < stride; i++) {
        const a = i >= ch ? out[i - ch] : 0;
        const b = prev ? prev[i] : 0;
        out[i] = (cur[i] + ((a + b) >> 1)) & 0xff;
      }
    } else if (f === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= ch ? out[i - ch] : 0;
        const b = prev ? prev[i] : 0;
        const c = i >= ch && prev ? prev[i - ch] : 0;
        out[i] = (cur[i] + paeth(a, b, c)) & 0xff;
      }
    } else {
      return { ok: false, why: `bad filter ${f}` };
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += 3) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = 255;
    }
  } else if (colourType === 0) {
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += 2) {
      const g = samples[s];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = samples[s + 1];
    }
  } else if (colourType === 3) {
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const idx = samples[i];
      if (idx * 3 + 2 >= plte.length) return { ok: false, why: 'palette index out of range' };
      rgba[d] = plte[idx * 3];
      rgba[d + 1] = plte[idx * 3 + 1];
      rgba[d + 2] = plte[idx * 3 + 2];
      rgba[d + 3] = trns && idx < trns.length ? trns[idx] : 255;
    }
  }
  // Apply tRNS key for grey/RGB: pixels of exactly the key value are transparent.
  if (trns && (colourType === 0 || colourType === 2)) {
    if (colourType === 0) {
      const key = (trns[0] << 8) | trns[1];
      for (let i = 0, d = 0; i < n; i++, d += 4) if (rgba[d] === key) rgba[d + 3] = 0;
    } else {
      const kr = (trns[0] << 8) | trns[1];
      const kg = (trns[2] << 8) | trns[3];
      const kb = (trns[4] << 8) | trns[5];
      for (let i = 0, d = 0; i < n; i++, d += 4) {
        if (rgba[d] === kr && rgba[d + 1] === kg && rgba[d + 2] === kb) rgba[d + 3] = 0;
      }
    }
  }
  return { ok: true, rgba, width, height };
}

// ---------------------------------------------------------------- analysis

function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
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
  const colours = many
    ? null
    : [...counts.keys()].map((c) => {
        const b = new Uint8Array(Uint32Array.of(c).buffer);
        return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
      });
  return { opaque, grey, colours };
}

// One fully transparent value (grey or RGB) the image may key by tRNS instead
// of an alpha channel: every pixel opaque or that exact value at alpha 0, and
// no opaque pixel of the same value.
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
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

// ---------------------------------------------------------------- filters

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = (cur[i] - (i >= bpp ? cur[i - bpp] : 0)) & 0xff;
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = (cur[i] - (prev ? prev[i] : 0)) & 0xff;
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev ? prev[i] : 0;
      out[i] = (cur[i] - ((a + b) >> 1)) & 0xff;
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev ? prev[i] : 0;
      const c = i >= bpp && prev ? prev[i - bpp] : 0;
      out[i] = (cur[i] - paeth(a, b, c)) & 0xff;
    }
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

// Filtered data of samples (height rows of width x bpp), each row behind its
// filter byte. choice: a fixed filter 0-4, or 'minsum' / 'pairs' / 'brute'
// (lowest type on a tie). Brute weighs each row's five trials by zlib level 4
// after the 32 KiB written before it.
function filtered(samples, width, height, bpp, choice, raw = new Uint8Array(height * (width * bpp + 1))) {
  const stride = width * bpp;
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else {
        cost = deflateSync(
          trial[t],
          before.length === 0
            ? { level: BRUTE_LEVEL, memLevel: 9 }
            : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before },
        ).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------- screen

const FILTERS = {
  palette: [0],
  paletteByLuminance: [0, 'minsum', 'brute'],
  channels: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'],
};

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', FILTERS.palette],
      ['luminance', FILTERS.paletteByLuminance],
    ]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: FILTERS.channels });
  return forms;
}

const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// Screen every form x filter choice by zlib level 6; smallest wins, first on tie.
function screen(rgba, width, height) {
  let best = null;
  let spare = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(
        form.samples,
        width,
        height,
        form.bpp,
        choice,
        spare !== null && spare.length === size ? spare : new Uint8Array(size),
      );
      spare = null;
      const zlib = deflateSync(data, { level: 6, memLevel: 8 });
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, choice, data, bytes };
      } else {
        spare = data;
      }
    }
  }
  return best;
}

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------- optimal deflate
// A zopfli-style optimal-parsing deflate: LZ77 match search by hash chains,
// shortest-path (dynamic programming) parse with a cost model, two passes
// (fixed-Huffman costs, then dynamic-Huffman costs), per-block Huffman tables
// (blocks of ~100 KiB of input), dynamic-vs-fixed choice per block. Fully
// deterministic: fixed work, no clock.

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function lenSymbol(len) {
  for (let s = 28; s >= 0; s--) if (len >= LEN_BASE[s]) return 257 + s;
  return 257;
}
function distSymbol(d) {
  for (let s = 29; s >= 0; s--) if (d >= DIST_BASE[s]) return s;
  return 0;
}

function adler32(data) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length; ) {
    const end = Math.min(data.length, i + 5552);
    for (; i < end; i++) {
      a += data[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// Optimal code lengths for frequencies, capped at maxBits, via Huffman
// (two-queue construction) plus a Kraft fix: lengths over the cap are cut to
// it, then the least-frequent codes shorter than the cap are lengthened until
// the code fits.
function huffmanLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const order = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) order.push(i);
  if (order.length === 0) return lengths;
  if (order.length === 1) {
    lengths[order[0]] = 1;
    return lengths;
  }
  order.sort((a, b) => freq[a] - freq[b] || a - b);
  const leaves = order.map((s) => ({ freq: freq[s], sym: s, left: null, right: null }));
  const internal = [];
  let li = 0;
  let ii = 0;
  const takeSmallest = () => {
    const lf = li < leaves.length ? leaves[li].freq : Infinity;
    const inf = ii < internal.length ? internal[ii].freq : Infinity;
    if (lf <= inf) return leaves[li++];
    return internal[ii++];
  };
  let root = null;
  for (let k = 0; k < order.length - 1; k++) {
    const a = takeSmallest();
    const b = takeSmallest();
    root = { freq: a.freq + b.freq, sym: -1, left: a, right: b };
    internal.push(root);
  }
  const stack = [{ node: root, depth: 0 }];
  while (stack.length > 0) {
    const { node, depth } = stack.pop();
    if (node.sym >= 0) {
      lengths[node.sym] = depth;
      continue;
    }
    stack.push({ node: node.left, depth: depth + 1 });
    stack.push({ node: node.right, depth: depth + 1 });
  }
  let maxLen = 0;
  for (let i = 0; i < n; i++) if (lengths[i] > maxLen) maxLen = lengths[i];
  if (maxLen > maxBits) {
    // Cap at maxBits, then repair the Kraft sum to exactly 1 (a complete
    // code; an incomplete one is rejected by decoders): each step moves one
    // code one level down (one code becomes two, Kraft unchanged) and
    // removes one capped code, freeing exactly one slot.
    const blCount = new Array(maxBits + 1).fill(0);
    for (let i = 0; i < n; i++) if (lengths[i] > 0) blCount[Math.min(lengths[i], maxBits)]++;
    let slots = 0;
    for (let l = 1; l <= maxBits; l++) slots += blCount[l] * (1 << (maxBits - l));
    let excess = slots - (1 << maxBits);
    while (excess > 0) {
      let bits = maxBits - 1;
      while (bits > 0 && blCount[bits] === 0) bits--;
      if (bits === 0) break;
      blCount[bits]--;
      blCount[bits + 1] += 2;
      blCount[maxBits]--;
      excess--;
    }
    // Reassign lengths from the repaired profile: most frequent first.
    const byFreq = [...order].sort((a, b) => freq[b] - freq[a] || a - b);
    let idx = 0;
    for (let l = 1; l <= maxBits; l++) {
      for (let k = 0; k < blCount[l]; k++) lengths[byFreq[idx++]] = l;
    }
  }
  return lengths;
}

// Canonical Huffman codes from lengths (MSB-first values; reverse before writing).
function canonicalCodes(lengths) {
  let maxLen = 0;
  for (const l of lengths) if (l > maxLen) maxLen = l;
  const blCount = new Uint16Array(maxLen + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Uint16Array(maxLen + 1);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Uint16Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    const l = lengths[i];
    if (l > 0) codes[i] = nextCode[l]++;
  }
  return codes;
}

function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) r = (r << 1) | ((code >> i) & 1);
  return r;
}

class BitWriter {
  constructor() {
    this.bytes = [];
    this.bitBuf = 0;
    this.bitCnt = 0;
  }
  write(value, count) {
    if (count === 0) return;
    this.bitBuf |= (value & ((1 << count) - 1)) << this.bitCnt;
    this.bitCnt += count;
    while (this.bitCnt >= 8) {
      this.bytes.push(this.bitBuf & 0xff);
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  align() {
    if (this.bitCnt > 0) {
      this.bytes.push(this.bitBuf & 0xff);
      this.bitBuf = 0;
      this.bitCnt = 0;
    }
  }
  result() {
    return Buffer.from(this.bytes);
  }
}

const MAX_CHAIN = 256;
const GOOD_LEN = 128;

// Longest match (and its distance) at every position, by hash chains, plus
// the longest match within a short distance (4096) as a second candidate:
// a slightly shorter match nearby often costs fewer distance bits.
function matchCache(data) {
  const n = data.length;
  const len = new Uint16Array(n);
  const dist = new Uint16Array(n);
  const len2 = new Uint16Array(n);
  const dist2 = new Uint16Array(n);
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const limit = n - 3;
  for (let i = 0; i <= limit; i++) {
    const h = ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & 0x7fff;
    let cur = head[h];
    let best = 0;
    let bestD = 0;
    let bestShort = 0;
    let bestShortD = 0;
    let probes = 0;
    while (cur !== -1 && probes < MAX_CHAIN) {
      const d = i - cur;
      if (d > 32768) break;
      if (best === 0 || data[cur + best] === data[i + best]) {
        let l = 0;
        const maxL = Math.min(258, n - i);
        while (l < maxL && data[cur + l] === data[i + l]) l++;
        if (l > best) {
          best = l;
          bestD = d;
          if (l >= GOOD_LEN || l >= maxL) break;
        }
        if (d <= 4096 && l > bestShort) {
          bestShort = l;
          bestShortD = d;
        }
      }
      cur = prev[cur];
      probes++;
    }
    if (best >= 3) {
      len[i] = best;
      dist[i] = bestD;
    }
    if (bestShort >= 3 && bestShortD !== bestD) {
      len2[i] = bestShort;
      dist2[i] = bestShortD;
    }
    prev[i] = head[h];
    head[h] = i;
  }
  return { len, dist, len2, dist2 };
}

// Shortest-path parse of data[start, end) under a cost model. Returns the
// symbol stream: symLen (0 = literal, else match length), symVal (literal
// byte or match length), symDist. from[]/symLenAt[] are indexed by end
// position (relative to start). Matches never cross `end`.
function parseDP(data, mlen, mdist, mlen2, mdist2, litCost, lenCost, distCost, start = 0, end = data.length) {
  const n = end - start;
  const cost = new Float64Array(n + 1).fill(Infinity);
  const from = new Int32Array(n + 1);
  const symLenAt = new Int32Array(n + 1);
  const symDistAt = new Int32Array(n + 1);
  cost[0] = 0;
  for (let ii = 0; ii < n; ii++) {
    const i = start + ii;
    const c = cost[ii];
    if (c === Infinity) continue;
    const lc = c + litCost[data[i]];
    if (lc < cost[ii + 1]) {
      cost[ii + 1] = lc;
      from[ii + 1] = ii;
      symLenAt[ii + 1] = 0;
    }
    const tryMatch = (ml, md) => {
      ml = Math.min(ml, end - i);
      if (ml < 3) return;
      const dc = distCost[md];
      const lo = Math.max(3, ml - 2);
      for (let L = ml; L >= lo; L--) {
        const mc = c + lenCost[L] + dc;
        if (mc < cost[ii + L]) {
          cost[ii + L] = mc;
          from[ii + L] = ii;
          symLenAt[ii + L] = L;
          symDistAt[ii + L] = md;
        }
      }
    };
    tryMatch(mlen[i], mdist[i]);
    tryMatch(mlen2[i], mdist2[i]);
  }
  // Reconstruct forward.
  let count = 0;
  for (let j = n; j > 0; ) {
    count++;
    j = from[j];
  }
  const symLen = new Int32Array(count);
  const symVal = new Int32Array(count);
  const symDist = new Int32Array(count);
  let k = count - 1;
  for (let j = n; j > 0; ) {
    const jj = from[j];
    const L = symLenAt[j];
    symLen[k] = L;
    if (L === 0) symVal[k] = data[start + jj];
    else {
      symVal[k] = L;
      symDist[k] = symDistAt[j];
    }
    k--;
    j = jj;
  }
  return { symLen, symVal, symDist, count, cost: cost[n] };
}

function fixedLitCost(sym) {
  if (sym < 144) return 8;
  if (sym < 256) return 9;
  if (sym < 280) return 7;
  return 8;
}

// Bit costs of every literal/length symbol (0..287), length (3..258) and
// distance (1..32768) under given lit/dist code lengths.
function costTables(litLen, distLen) {
  const litCost = new Float64Array(288);
  for (let s = 0; s < 288; s++) litCost[s] = litLen[s] > 0 ? litLen[s] : 20;
  const lenCost = new Float64Array(259);
  for (let L = 3; L <= 258; L++) {
    const s = lenSymbol(L);
    lenCost[L] = (litLen[s] > 0 ? litLen[s] : 20) + LEN_EXTRA[s - 257];
  }
  const distCost = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) {
    const s = distSymbol(d);
    distCost[d] = (distLen[s] > 0 ? distLen[s] : 20) + DIST_EXTRA[s];
  }
  return { litCost, lenCost, distCost };
}

function fixedCostTables() {
  const litCost = new Float64Array(288);
  for (let s = 0; s < 288; s++) litCost[s] = fixedLitCost(s);
  const lenCost = new Float64Array(259);
  for (let L = 3; L <= 258; L++) {
    const s = lenSymbol(L);
    lenCost[L] = fixedLitCost(s) + LEN_EXTRA[s - 257];
  }
  const distCost = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) distCost[d] = 5 + DIST_EXTRA[distSymbol(d)];
  return { litCost, lenCost, distCost };
}

// Frequencies of the symbols in [start, end) of a parse, plus end-of-block.
function blockFrequencies(symLen, symVal, symDist, start, end) {
  const litFreq = new Float64Array(288);
  const distFreq = new Float64Array(30);
  for (let k = start; k < end; k++) {
    if (symLen[k] === 0) litFreq[symVal[k]]++;
    else {
      litFreq[lenSymbol(symVal[k])]++;
      distFreq[distSymbol(symDist[k])]++;
    }
  }
  litFreq[256] = 1;
  return { litFreq, distFreq };
}

// Fixed Huffman lengths.
function fixedLengths() {
  const litLen = new Uint8Array(288);
  for (let s = 0; s < 288; s++) litLen[s] = fixedLitCost(s);
  const distLen = new Uint8Array(30).fill(5);
  return { litLen, distLen };
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// RLE-encode code lengths into (symbol, extraValue, extraBits) triples.
function rleLengths(lengths) {
  const out = [];
  let i = 0;
  const total = lengths.length;
  while (i < total) {
    const v = lengths[i];
    let run = 1;
    while (i + run < total && lengths[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) {
        const n = Math.min(r, 138);
        out.push([18, n - 11, 7]);
        r -= n;
      }
      if (r >= 3) {
        out.push([17, r - 3, 3]);
        r = 0;
      }
      while (r-- > 0) out.push([0, 0, 0]);
    } else {
      out.push([v, 0, 0]);
      let r = run - 1;
      while (r >= 3) {
        const n = Math.min(r, 6);
        out.push([16, n - 3, 2]);
        r -= n;
      }
      while (r-- > 0) out.push([v, 0, 0]);
    }
    i += run;
  }
  return out;
}

// Emit one deflate block of symbols [start, end) with dynamic Huffman codes.
function emitDynamicBlock(w, symLen, symVal, symDist, start, end, isLast) {
  const { litFreq, distFreq } = blockFrequencies(symLen, symVal, symDist, start, end);
  let litLen = huffmanLengths(litFreq, 15);
  let distLen = huffmanLengths(distFreq, 15);
  let maxLit = 256;
  for (let s = 287; s > 256; s--) {
    if (litLen[s] > 0) {
      maxLit = s;
      break;
    }
  }
  let maxDist = 0;
  for (let s = 29; s >= 0; s--) {
    if (distLen[s] > 0) {
      maxDist = s;
      break;
    }
  }
  if (maxDist === 0 && distLen[0] === 0) distLen[0] = 1; // no matches: one dummy distance code
  const litCount = maxLit + 1;
  const distCount = maxDist + 1;
  const all = new Uint8Array(litCount + distCount);
  all.set(litLen.subarray(0, litCount), 0);
  all.set(distLen.subarray(0, distCount), litCount);
  const rle = rleLengths(all);
  const clFreq = new Float64Array(19);
  for (const [s] of rle) clFreq[s]++;
  const clLen = huffmanLengths(clFreq, 7);
  let maxCl = 3;
  for (let i = 18; i > 3; i--) {
    if (clLen[CL_ORDER[i]] > 0) {
      maxCl = i;
      break;
    }
  }
  const clCodes = canonicalCodes(clLen);
  const litCodes = canonicalCodes(litLen);
  const distCodes = canonicalCodes(distLen);
  w.write(isLast ? 1 : 0, 1);
  w.write(2, 2); // dynamic
  w.write(litCount - 257, 5);
  w.write(distCount - 1, 5);
  w.write(maxCl + 1 - 4, 4);
  for (let i = 0; i <= maxCl; i++) w.write(clLen[CL_ORDER[i]], 3);
  for (const [s, extra, bits] of rle) {
    w.write(reverseBits(clCodes[s], clLen[s]), clLen[s]);
    if (bits > 0) w.write(extra, bits);
  }
  for (let k = start; k < end; k++) {
    if (symLen[k] === 0) {
      const s = symVal[k];
      w.write(reverseBits(litCodes[s], litLen[s]), litLen[s]);
    } else {
      const L = symVal[k];
      const ls = lenSymbol(L);
      w.write(reverseBits(litCodes[ls], litLen[ls]), litLen[ls]);
      if (LEN_EXTRA[ls - 257] > 0) w.write(L - LEN_BASE[ls - 257], LEN_EXTRA[ls - 257]);
      const ds = distSymbol(symDist[k]);
      w.write(reverseBits(distCodes[ds], distLen[ds]), distLen[ds]);
      if (DIST_EXTRA[ds] > 0) w.write(symDist[k] - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  w.write(reverseBits(litCodes[256], litLen[256]), litLen[256]);
}

// Emit one deflate block of symbols [start, end) with fixed Huffman codes.
function emitFixedBlock(w, symLen, symVal, symDist, start, end, isLast) {
  const { litLen, distLen } = fixedLengths();
  const litCodes = canonicalCodes(litLen);
  const distCodes = canonicalCodes(distLen);
  w.write(isLast ? 1 : 0, 1);
  w.write(1, 2); // fixed
  for (let k = start; k < end; k++) {
    if (symLen[k] === 0) {
      const s = symVal[k];
      w.write(reverseBits(litCodes[s], litLen[s]), litLen[s]);
    } else {
      const L = symVal[k];
      const ls = lenSymbol(L);
      w.write(reverseBits(litCodes[ls], litLen[ls]), litLen[ls]);
      if (LEN_EXTRA[ls - 257] > 0) w.write(L - LEN_BASE[ls - 257], LEN_EXTRA[ls - 257]);
      const ds = distSymbol(symDist[k]);
      w.write(reverseBits(distCodes[ds], distLen[ds]), distLen[ds]);
      if (DIST_EXTRA[ds] > 0) w.write(symDist[k] - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  w.write(reverseBits(litCodes[256], litLen[256]), litLen[256]);
}

// Emit the symbol stream as deflate blocks (each block dynamic or fixed,
// whichever is smaller). blocks: array of [start, end) symbol ranges.
function emitBlocks(symLen, symVal, symDist, blocks) {
  const dyn = new BitWriter();
  const fix = new BitWriter();
  for (let b = 0; b < blocks.length; b++) {
    const [start, end] = blocks[b];
    const last = b === blocks.length - 1;
    emitDynamicBlock(dyn, symLen, symVal, symDist, start, end, last);
    emitFixedBlock(fix, symLen, symVal, symDist, start, end, last);
  }
  dyn.align();
  fix.align();
  const d = dyn.result();
  const f = fix.result();
  return d.length <= f.length ? d : f;
}

// Split the symbol stream into blocks of about BLOCK_BYTES of input each,
// cutting at symbol boundaries.
const BLOCK_BYTES = 100000;

function splitBlocks(symLen, symVal) {
  const blocks = [];
  let start = 0;
  let pos = 0;
  let next = BLOCK_BYTES;
  for (let k = 0; k < symLen.length; k++) {
    pos += symLen[k] === 0 ? 1 : symVal[k];
    if (pos >= next && k + 1 < symLen.length) {
      blocks.push([start, k + 1]);
      start = k + 1;
      next += BLOCK_BYTES;
    }
  }
  blocks.push([start, symLen.length]);
  return blocks;
}

// Optimal-parsing deflate of data, returned as a full zlib stream.
function deflateOptimal(data) {
  const n = data.length;
  const { len: mlen, dist: mdist, len2: mlen2, dist2: mdist2 } = matchCache(data);
  // Pass 1: fixed-Huffman costs.
  const fixed = fixedCostTables();
  let parsed = parseDP(data, mlen, mdist, mlen2, mdist2, fixed.litCost, fixed.lenCost, fixed.distCost);
  // Pass 2: dynamic costs from pass 1's frequencies.
  const f1 = blockFrequencies(parsed.symLen, parsed.symVal, parsed.symDist, 0, parsed.count);
  const litLen2 = huffmanLengths(f1.litFreq, 15);
  const distLen2 = huffmanLengths(f1.distFreq, 15);
  const dyn = costTables(litLen2, distLen2);
  const parsed2 = parseDP(data, mlen, mdist, mlen2, mdist2, dyn.litCost, dyn.lenCost, dyn.distCost);
  if (parsed2.cost + litLen2[256] < parsed.cost + fixedLitCost(256)) parsed = parsed2;
  // Pass 3: re-parse each ~100 KiB block with that block's own Huffman
  // costs, then keep whichever parse emits smaller (pass 2 or pass 3).
  const blocks = splitBlocks(parsed.symLen, parsed.symVal);
  let pos = 0;
  const bounds = [0];
  for (const [s, e] of blocks) {
    for (let k = s; k < e; k++) pos += parsed.symLen[k] === 0 ? 1 : parsed.symVal[k];
    bounds.push(pos);
  }
  let total3 = 0;
  const parts3 = [];
  for (let b = 0; b < blocks.length; b++) {
    const [s, e] = blocks[b];
    const f = blockFrequencies(parsed.symLen, parsed.symVal, parsed.symDist, s, e);
    const ll = huffmanLengths(f.litFreq, 15);
    const dl = huffmanLengths(f.distFreq, 15);
    const ct = costTables(ll, dl);
    const p = parseDP(data, mlen, mdist, mlen2, mdist2, ct.litCost, ct.lenCost, ct.distCost, bounds[b], bounds[b + 1]);
    parts3.push(p);
    total3 += p.count;
  }
  const symLen3 = new Int32Array(total3);
  const symVal3 = new Int32Array(total3);
  const symDist3 = new Int32Array(total3);
  let at = 0;
  for (const p of parts3) {
    symLen3.set(p.symLen, at);
    symVal3.set(p.symVal, at);
    symDist3.set(p.symDist, at);
    at += p.count;
  }
  const { symLen, symVal, symDist, count } = parsed;
  // Whole input as one block vs split into ~100 KiB blocks, for each parse:
  // emit all four, keep the smallest.
  const whole = emitBlocks(symLen, symVal, symDist, [[0, count]]);
  const split = emitBlocks(symLen, symVal, symDist, blocks);
  const whole3 = emitBlocks(symLen3, symVal3, symDist3, [[0, total3]]);
  const split3 = emitBlocks(symLen3, symVal3, symDist3, splitBlocks(symLen3, symVal3));
  let body = whole;
  if (split.length < body.length) body = split;
  if (whole3.length < body.length) body = whole3;
  if (split3.length < body.length) body = split3;
  const out = Buffer.alloc(2 + body.length + 4);
  out[0] = 0x78;
  out[1] = 0x9c;
  body.copy(out, 2);
  out.writeUInt32BE(adler32(data), 2 + body.length);
  return out;
}

// ---------------------------------------------------------------- main

for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (!image.ok) throw new Error(`${id}/image.png: ${image.why}`);
  const best = screen(image.rgba, image.width, image.height);
  const opt = deflateOptimal(best.data);
  const z9 = deflateSync(best.data, { level: 9, memLevel: 9 });
  const zlib = opt.length <= z9.length ? opt : z9;
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), pngOfForm(image.width, image.height, best.form, zlib));
}
