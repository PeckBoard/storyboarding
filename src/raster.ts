// A small picture buffer for the guide pictures (setMock.ts, mannequin.ts):
// one palette index per pixel, a depth and an owner beside it, out as a PNG
// for a tool answer or as XPM text for a file. Pure; no host call.
//
// Kept cheap on purpose: the plugin runs in an interpreter, so pictures are
// GUIDE_W wide and shapes are filled as spans, not ray traced.

export const GUIDE_W = 800;

export type RGB = [number, number, number];

export class Canvas {
  readonly px: Uint8Array;
  /// Nearer is larger; 0 is nothing.
  readonly near: Float32Array;
  /// What owns the pixel, -1 for nothing.
  readonly owner: Int32Array;
  readonly palette: RGB[] = [];
  private readonly known = new Map<string, number>();

  constructor(
    readonly w: number,
    readonly h: number,
    background: RGB,
  ) {
    this.px = new Uint8Array(w * h);
    this.near = new Float32Array(w * h);
    this.owner = new Int32Array(w * h).fill(-1);
    this.colour(background);
  }

  /// The palette index of a colour; past 256 the nearest one there is.
  colour(c: RGB): number {
    const rgb = c.map((v) => Math.max(0, Math.min(255, Math.round(v)))) as RGB;
    const key = rgb.join();
    const hit = this.known.get(key);
    if (hit !== undefined) return hit;
    let at = this.palette.length;
    if (at < 256) this.palette.push(rgb);
    else {
      let best = Infinity;
      this.palette.forEach((p, i) => {
        const d = (p[0] - rgb[0]) ** 2 + (p[1] - rgb[1]) ** 2 + (p[2] - rgb[2]) ** 2;
        if (d < best) {
          best = d;
          at = i;
        }
      });
    }
    this.known.set(key, at);
    return at;
  }

  /// Fill a convex polygon of [x, y, nearness] corners, nearest wins.
  fill(points: [number, number, number][], colour: number, owner: number): void {
    const n = points.length;
    if (n < 3) return;
    let top = Infinity;
    let bottom = -Infinity;
    for (const p of points) {
      if (p[1] < top) top = p[1];
      if (p[1] > bottom) bottom = p[1];
    }
    const y1 = Math.min(this.h - 1, Math.ceil(bottom - 0.5) - 1);
    for (let y = Math.max(0, Math.ceil(top - 0.5)); y <= y1; y++) {
      const cy = y + 0.5;
      let xa = Infinity;
      let xb = -Infinity;
      let za = 0;
      let zb = 0;
      for (let i = 0; i < n; i++) {
        const a = points[i];
        const b = points[(i + 1) % n];
        if (a[1] <= cy === b[1] <= cy) continue;
        const t = (cy - a[1]) / (b[1] - a[1]);
        const x = a[0] + (b[0] - a[0]) * t;
        const z = a[2] + (b[2] - a[2]) * t;
        if (x < xa) {
          xa = x;
          za = z;
        }
        if (x > xb) {
          xb = x;
          zb = z;
        }
      }
      if (!(xb > xa)) continue;
      const step = (zb - za) / (xb - xa);
      const from = Math.max(0, Math.ceil(xa - 0.5));
      const to = Math.min(this.w - 1, Math.ceil(xb - 0.5) - 1);
      let z = za + (from + 0.5 - xa) * step;
      for (let i = y * this.w + from, e = y * this.w + to; i <= e; i++, z += step) {
        if (z <= this.near[i]) continue;
        this.near[i] = z;
        this.px[i] = colour;
        this.owner[i] = owner;
      }
    }
  }

  /// A one-pixel line that things in front of it hide; `seen` gets each pixel
  /// of it that is not hidden.
  line(a: [number, number, number], b: [number, number, number], colour: number, seen?: (x: number, y: number) => void): void {
    // Only the part inside the picture is walked.
    let t0 = 0;
    let t1 = 1;
    for (const [p, d, max] of [
      [a[0], b[0] - a[0], this.w - 1],
      [a[1], b[1] - a[1], this.h - 1],
    ]) {
      if (Math.abs(d) < 1e-9) {
        if (p < 0 || p > max) return;
        continue;
      }
      const u = (0 - p) / d;
      const v = (max - p) / d;
      t0 = Math.max(t0, Math.min(u, v));
      t1 = Math.min(t1, Math.max(u, v));
    }
    if (t0 >= t1) return;
    const steps = Math.max(1, Math.ceil(Math.max(Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1])) * (t1 - t0)));
    for (let i = 0; i <= steps; i++) {
      const t = t0 + ((t1 - t0) * i) / steps;
      const x = Math.round(a[0] + (b[0] - a[0]) * t);
      const y = Math.round(a[1] + (b[1] - a[1]) * t);
      if ((a[2] + (b[2] - a[2]) * t) * 1.01 < this.near[y * this.w + x]) continue;
      this.px[y * this.w + x] = colour;
      seen?.(x, y);
    }
  }

  rect(x0: number, y0: number, x1: number, y1: number, colour: number): void {
    for (let y = Math.max(0, y0); y < Math.min(this.h, y1); y++) this.px.fill(colour, y * this.w + Math.max(0, x0), y * this.w + Math.min(this.w, x1));
  }

  text(s: string, x: number, y: number, scale: number, colour: number): void {
    for (const ch of s) {
      const rows = FONT[ch];
      if (rows) {
        for (let r = 0; r < 7; r++) {
          const bits = parseInt(rows.slice(r * 2, r * 2 + 2), 16);
          for (let c = 0; c < 5; c++) if (bits & (16 >> c)) this.rect(x + c * scale, y + r * scale, x + (c + 1) * scale, y + (r + 1) * scale, colour);
        }
      }
      x += 6 * scale;
    }
  }

  png(): string {
    const raw = new Uint8Array((this.w + 1) * this.h);
    for (let y = 0; y < this.h; y++) raw.set(this.px.subarray(y * this.w, (y + 1) * this.w), y * (this.w + 1) + 1);
    const out: number[][] = [];
    const head = [...be32(this.w), ...be32(this.h), 8, 3, 0, 0, 0];
    out.push([137, 80, 78, 71, 13, 10, 26, 10], chunk("IHDR", Uint8Array.from(head)));
    out.push(chunk("PLTE", Uint8Array.from(this.palette.flat())));
    return base64([...out.map((c) => Uint8Array.from(c)), Uint8Array.from(be32(0)), ...deflated(raw), Uint8Array.from(chunk("IEND", new Uint8Array(0)))]);
  }

  /// The picture as an XPM text file: a text file is the only kind a plugin
  /// can write, and ffmpeg and ImageMagick read this one as an image. Two
  /// letters a pixel whatever the colours: the host call that writes it is JSON,
  /// where a control character (a dark sample of a PNM file) takes six bytes.
  xpm(): string {
    return xpmOf(this.px, this.w, this.h, this.palette);
  }
}

/// A black and white picture of a mask, as XPM text.
export function maskXpm(mask: Uint8Array, w: number, h: number): string {
  return xpmOf(mask, w, h, [
    [0, 0, 0],
    [255, 255, 255],
  ]);
}

const XPM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+-";

function xpmOf(px: Uint8Array, w: number, h: number, palette: RGB[]): string {
  const keys = palette.map((_, i) => XPM[i >> 6] + XPM[i & 63]);
  const rows: string[] = [`/* XPM */\nstatic char *guide[] = {\n"${w} ${h} ${palette.length} 2"`];
  palette.forEach((c, i) => rows.push(`"${keys[i]} c #${c.map((v) => v.toString(16).padStart(2, "0")).join("")}"`));
  for (let y = 0; y < h; y++) {
    let row = "";
    for (let i = y * w, e = i + w; i < e; i++) row += keys[px[i]];
    rows.push(`"${row}"`);
  }
  return `${rows.join(",\n")}\n};\n`;
}

/// The mask grown by `r` pixels each way.
export function grow(mask: Uint8Array, w: number, h: number, r: number): Uint8Array {
  const wide = new Uint8Array(mask.length);
  for (let y = 0; y < h; y++) {
    let left = 0;
    for (let x = -r; x < w; x++) {
      if (x + r < w && mask[y * w + x + r]) left = 2 * r + 1;
      if (left > 0) {
        if (x >= 0) wide[y * w + x] = 1;
        left--;
      }
    }
  }
  const out = new Uint8Array(mask.length);
  for (let x = 0; x < w; x++) {
    let left = 0;
    for (let y = -r; y < h; y++) {
      if (y + r < h && wide[(y + r) * w + x]) left = 2 * r + 1;
      if (left > 0) {
        if (y >= 0) out[y * w + x] = 1;
        left--;
      }
    }
  }
  return out;
}

/// Mark the pixels inside a polygon.
export function fillMask(mask: Uint8Array, w: number, h: number, poly: [number, number][]): void {
  for (let y = 0; y < h; y++) {
    const cy = y + 0.5;
    const xs: number[] = [];
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i];
      const b = poly[(i + 1) % poly.length];
      if (a[1] <= cy !== b[1] <= cy) xs.push(a[0] + ((cy - a[1]) / (b[1] - a[1])) * (b[0] - a[0]));
    }
    xs.sort((p, q) => p - q);
    for (let i = 0; i + 1 < xs.length; i += 2) {
      const from = Math.max(0, Math.ceil(xs[i] - 0.5));
      const to = Math.min(w, Math.ceil(xs[i + 1] - 0.5));
      if (to > from) mask.fill(1, y * w + from, y * w + to);
    }
  }
}

// ── PNG ─────────────────────────────────────────────────────────────────────

function be32(n: number): number[] {
  return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
}

let crcTable: Uint32Array | null = null;

function crcOf(parts: Uint8Array[]): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (const p of parts) for (let i = 0; i < p.length; i++) c = crcTable[(c ^ p[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function ascii(s: string): number[] {
  return [...s].map((c) => c.charCodeAt(0));
}

function chunk(type: string, data: Uint8Array): number[] {
  const t = Uint8Array.from(ascii(type));
  return [...be32(data.length), ...t, ...data, ...be32(crcOf([t, data]))];
}

/// The pixels in a zlib stream with run lengths only (fixed codes, distance
/// one): flat pictures shrink some thirtyfold, with no window to search. The
/// caller puts a zero length first; it is replaced here, so the pieces are
/// the IDAT chunk without its length.
function deflated(raw: Uint8Array): Uint8Array[] {
  const out: number[] = [0x78, 0x01];
  let acc = 0;
  let bits = 0;
  const put = (v: number, n: number) => {
    acc |= v << bits;
    bits += n;
    while (bits >= 8) {
      out.push(acc & 255);
      acc >>>= 8;
      bits -= 8;
    }
  };
  const rev = (v: number, n: number) => {
    let r = 0;
    for (let i = 0; i < n; i++) r = (r << 1) | ((v >> i) & 1);
    return r;
  };
  const lit: [number, number][] = [];
  for (let v = 0; v < 288; v++) {
    if (v < 144) lit.push([rev(0x30 + v, 8), 8]);
    else if (v < 256) lit.push([rev(0x190 + v - 144, 9), 9]);
    else if (v < 280) lit.push([rev(v - 256, 7), 7]);
    else lit.push([rev(0xc0 + v - 280, 8), 8]);
  }
  put(1, 1);
  put(1, 2);
  const n = raw.length;
  for (let i = 0; i < n; ) {
    const v = raw[i];
    put(lit[v][0], lit[v][1]);
    i++;
    let run = 0;
    while (i + run < n && raw[i + run] === v) run++;
    i += run;
    // 258 is the longest match (code 285, no extra bits); distance code 0.
    for (; run >= 258; run -= 258) {
      put(lit[285][0], lit[285][1]);
      put(0, 5);
    }
    if (run >= 3) {
      let c = 0;
      while (c + 1 < LEN_BASE.length && LEN_BASE[c + 1] <= run) c++;
      put(lit[257 + c][0], lit[257 + c][1]);
      put(run - LEN_BASE[c], LEN_EXTRA[c]);
      put(0, 5);
    } else for (; run > 0; run--) put(lit[v][0], lit[v][1]);
  }
  put(lit[256][0], lit[256][1]);
  if (bits > 0) put(0, 8 - bits);
  let a = 1;
  let b = 0;
  for (let i = 0; i < n; ) {
    for (const e = Math.min(n, i + 3800); i < e; i++) {
      a += raw[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  out.push(...be32(((b << 16) | a) >>> 0));
  const data = Uint8Array.from(out);
  const type = Uint8Array.from(ascii("IDAT"));
  idatLength = data.length;
  return [type, data, Uint8Array.from(be32(crcOf([type, data])))];
}

let idatLength = 0;
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5];

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function base64(parts: Uint8Array[]): string {
  // The zero length before IDAT, now that it is known.
  const at = parts.findIndex((p) => p.length === 4 && ascii("IDAT").every((c, i) => p[i] === c));
  if (at > 0) parts[at - 1] = Uint8Array.from(be32(idatLength));
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    all.set(p, o);
    o += p.length;
  }
  const out: string[] = [];
  let line = "";
  for (let i = 0; i < all.length; i += 3) {
    const v = (all[i] << 16) | ((all[i + 1] ?? 0) << 8) | (all[i + 2] ?? 0);
    line += B64[v >> 18] + B64[(v >> 12) & 63] + (i + 1 < all.length ? B64[(v >> 6) & 63] : "=") + (i + 2 < all.length ? B64[v & 63] : "=");
    if (line.length > 4000) {
      out.push(line);
      line = "";
    }
  }
  return out.join("") + line;
}

/// 5 × 7 letters, one hex byte a row.
const FONT: Record<string, string> = {
  A: "0E11111F111111", B: "1E11111E11111E", C: "0E11101010110E", D: "1E11111111111E", E: "1F10101E10101F", F: "1F10101E101010",
  G: "0E11101711110F", H: "1111111F111111", I: "0E04040404040E", J: "0702020202120C", K: "11121418141211", L: "1010101010101F",
  M: "111B1515111111", N: "11191513111111", O: "0E11111111110E", P: "1E11111E101010", Q: "0E11111115120D", R: "1E11111E141211",
  S: "0F10100E01011E", T: "1F040404040404", U: "1111111111110E", V: "11111111110A04", W: "11111115151B11", X: "11110A040A1111",
  Y: "11110A04040404", Z: "1F01020408101F", "0": "0E11131519110E", "1": "040C040404040E", "2": "0E11010608101F", "3": "1E01010E01011E",
  "4": "02060A121F0202", "5": "1F101E0101110E", "6": "0608101E11110E", "7": "1F010204080808", "8": "0E11110E11110E", "9": "0E11110F01020C",
  "-": "0000001F000000",
};
