// png-squeeze-01-run-20261127 — a lossless PNG squeezer, written fresh for this entry.
//
// Reads each 1280x720 RGBA screenshot from /input/<id>/image.png and writes the
// smallest lossless PNG it can find to /output/<id>/image.png. Only Node's
// built-in modules are used; nothing is installed, nothing is read from the
// network, and the output is a pure function of the input bytes, so two runs
// write identical bytes.
//
// How it squeezes, per image:
//   1. Analyse the pixels once: opaque or not, grey or not, and how many
//      distinct colours there are (up to 257 — more than that and the count
//      stops, the image is not a palette image).
//   2. Pick the colour forms that can hold the image exactly:
//        - at most 256 colours: a palette (colour type 3), tried twice —
//          entries ordered by frequency, and by luminance — plus the grey
//          form when the image is grey;
//        - grey: grey (type 0), or grey+alpha (type 4), or grey with a
//          single fully-transparent value keyed by tRNS (type 0 + tRNS);
//        - otherwise: RGB (type 2) when opaque or single-key transparent,
//          else RGBA (type 6).
//      A palette stores one byte a pixel instead of three or four, and
//      dropping an all-opaque alpha channel saves a quarter of the data.
//   3. For each form, filter every row five ways (None, Sub, Up, Average,
//      Paeth) in one pass and keep four candidate filtered streams: the
//      fixed filter with the smallest total signed-byte sum, the per-row
//      minimum-sum choice, the per-row fewest-distinct-byte-pairs choice,
//      and a brute-force choice that picks, row by row, the filter whose
//      deflate (level 4, dictionary = the previous 32 KiB already chosen)
//      is shortest — the greedy search the kit's own scale compressor
//      uses, which tracks real compressed size instead of a heuristic.
//   4. Screen the candidates with one zlib run each (level 6) and keep the
//      smallest, counting its PLTE/tRNS chunk overhead. Then re-deflate
//      the winner at level 9 under five settings (default, filtered,
//      filtered with memLevel 9, run-length, Huffman-only) and keep the
//      smallest stream. Only IHDR, PLTE, tRNS, IDAT and IEND chunks are written,
//      bit depth 8, no interlace — exactly what the checker reads.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------- PNG writing

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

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

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  Buffer.from(data).copy(out, 8);
  out.writeUInt32BE(crc32(out, 4, 8 + data.length), 8 + data.length);
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = Buffer.alloc(13);
  d.writeUInt32BE(width, 0);
  d.writeUInt32BE(height, 4);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------- PNG reading

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// Decode any bit-depth-8, non-interlaced PNG of colour type 0, 2, 3, 4 or 6
// into RGBA bytes. Returns { ok, width, height, rgba } or { ok: false, why }.
function decodePng(bytes) {
  const fail = (why) => ({ ok: false, why });
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) {
    return fail('not a PNG');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) return fail('bytes after IEND');
    if (at + 12 > bytes.length) return fail('truncated chunk');
    const len = view.getUint32(at);
    if (at + 12 + len > bytes.length) return fail('chunk overruns file');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = {
        width: dv.getUint32(0),
        height: dv.getUint32(4),
        depth: data[8],
        colourType: data[9],
      };
      if (header.depth !== 8 || !Object.hasOwn(CHANNELS, header.colourType)) {
        return fail('unsupported IHDR');
      }
      if (data[12] !== 0) return fail('interlaced');
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      ended = true;
    } else {
      return fail(`unexpected chunk ${type}`);
    }
  }
  if (!header || !ended || idat.length === 0) return fail('incomplete PNG');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  let raw;
  try {
    raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), {
      maxOutputLength: expected + 1,
    });
  } catch {
    return fail('bad IDAT zlib stream');
  }
  if (raw.length !== expected) return fail('IDAT inflates to wrong size');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) return fail(`row ${y} filter ${ft}`);
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
      }
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
      }
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] =
          raw[src + i] +
          (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] =
        ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) return fail('palette index out of range');
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { ok: true, width, height, rgba };
}

// ---------------------------------------------------------------- Filtering

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

// Sum of a filtered row's bytes read as signed values — the PNG spec's
// minimum-sum heuristic cost.
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// ---------------------------------------------------------------- Analysis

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
      } else {
        counts.set(c, k + 1);
      }
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
    });
  }
  return { opaque, grey, colours };
}

// The one fully-transparent value the image may key by tRNS instead of an
// alpha channel: every non-opaque pixel is that exact value at alpha 0,
// and no opaque pixel shares the value. Null when there is none.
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
    if (ct === 0) {
      out[s] = rgba[d];
    } else if (ct === 4) {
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
  const trns =
    transparent === 0
      ? null
      : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

function channelForm(rgba, analysis) {
  const { opaque, grey } = analysis;
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) {
      trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
    }
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  return { colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns };
}

function formsOf(rgba) {
  const a = analyse(rgba);
  const forms = [];
  if (a.colours !== null) {
    forms.push(paletteForm(rgba, a.colours, 'count'));
    forms.push(paletteForm(rgba, a.colours, 'luminance'));
    if (a.grey) forms.push(channelForm(rgba, a));
    return forms;
  }
  forms.push(channelForm(rgba, a));
  return forms;
}

// ---------------------------------------------------------------- Candidates

// Build the candidate filtered streams for one form in a single pass over
// the rows: the best fixed filter (by total signed sum), the per-row
// minimum-sum stream, the per-row fewest-distinct-pairs stream, and the
// per-row brute-force stream (each row's filter chosen by its real deflate
// length at level 4, with the already-chosen bytes as dictionary).
function candidatesOf(form, width, height) {
  const { samples, bpp } = form;
  const stride = width * bpp;
  const rowLen = stride + 1;
  const size = height * rowLen;
  const fixed = Array.from({ length: 5 }, () => new Uint8Array(size));
  const minsum = new Uint8Array(size);
  const pairs = new Uint8Array(size);
  const brute = new Uint8Array(size);
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const trialRow = Array.from({ length: 5 }, () => new Uint8Array(rowLen));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * rowLen;
    let bestSum = Infinity;
    let bestSumType = 0;
    let bestPairs = Infinity;
    let bestPairsType = 0;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      const s = signedSum(trial[t]);
      if (s < bestSum) {
        bestSum = s;
        bestSumType = t;
      }
      stamp++;
      let np = 0;
      for (let i = 1; i < stride; i++) {
        const pair = (trial[t][i - 1] << 8) | trial[t][i];
        if (seen[pair] !== stamp) {
          seen[pair] = stamp;
          np++;
        }
      }
      if (np < bestPairs) {
        bestPairs = np;
        bestPairsType = t;
      }
      fixed[t][at] = t;
      fixed[t].set(trial[t], at + 1);
    }
    minsum[at] = bestSumType;
    minsum.set(trial[bestSumType], at + 1);
    pairs[at] = bestPairsType;
    pairs.set(trial[bestPairsType], at + 1);
    // Brute force: shortest real deflate of this row after the context.
    const before = brute.subarray(Math.max(0, at - 32768), at);
    let bestLen = Infinity;
    let bestType = 0;
    for (let t = 0; t < 5; t++) {
      trialRow[t][0] = t;
      trialRow[t].set(trial[t], 1);
      const len = deflateSync(
        trialRow[t],
        before.length === 0
          ? { level: 4, memLevel: 9 }
          : { level: 4, memLevel: 9, dictionary: before },
      ).length;
      if (len < bestLen) {
        bestLen = len;
        bestType = t;
      }
    }
    brute[at] = bestType;
    brute.set(trial[bestType], at + 1);
  }
  // Screen every fixed filter, not just the one with the smallest signed
  // sum: on noisy or photo-like rows the signed sum can crown a filter
  // that deflates worse, and on some images (practice i002, i007) no
  // filter at all beats every filter. Each fixed stream is already built
  // above, so screening all five costs four extra zlib runs a form.
  return [
    { name: 'fixed-0', raw: fixed[0] },
    { name: 'fixed-1', raw: fixed[1] },
    { name: 'fixed-2', raw: fixed[2] },
    { name: 'fixed-3', raw: fixed[3] },
    { name: 'fixed-4', raw: fixed[4] },
    { name: 'minsum', raw: minsum },
    { name: 'pairs', raw: pairs },
    { name: 'brute', raw: brute },
  ];
}

const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };

function chunkBytes(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

// The smallest lossless PNG of one image.
function encodeBest(rgba, width, height) {
  let best = null;
  for (const form of formsOf(rgba)) {
    const overhead = chunkBytes(form);
    for (const cand of candidatesOf(form, width, height)) {
      const zlib = deflateSync(cand.raw, SCREEN);
      const bytes = zlib.length + overhead;
      if (best === null || bytes < best.bytes) {
        best = { form, raw: cand.raw, bytes, name: cand.name };
      }
    }
  }
  // Final squeeze of the winning stream at level 9 under five settings.
  let idat = null;
  for (const opts of [
    { level: 9 },
    { level: 9, strategy: constants.Z_FILTERED },
    { level: 9, strategy: constants.Z_FILTERED, memLevel: 9 },
    { level: 9, strategy: constants.Z_RLE },
    { level: 9, strategy: constants.Z_HUFFMAN_ONLY },
  ]) {
    const z = deflateSync(best.raw, opts);
    if (idat === null || z.length < idat.length) idat = z;
  }
  const chunks = [chunk('IHDR', ihdrOf(width, height, best.form.colourType))];
  if (best.form.plte !== null) chunks.push(chunk('PLTE', best.form.plte));
  if (best.form.trns !== null) chunks.push(chunk('tRNS', best.form.trns));
  chunks.push(chunk('IDAT', idat));
  chunks.push(chunk('IEND', new Uint8Array(0)));
  return Buffer.concat([Buffer.from(SIGNATURE), ...chunks]);
}

// ---------------------------------------------------------------- Entry point

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (!image.ok) throw new Error(`${id}/image.png: ${image.why}`);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encodeBest(image.rgba, image.width, image.height));
}
