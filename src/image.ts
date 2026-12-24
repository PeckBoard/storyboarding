// Image helpers for `sbr_set_panes`: a content id when the caller did not
// hash the file, the mime type from the file name, and the pixel size read
// out of the file header. Pure (it works on the base64 the host returned), so
// it is unit-tested on fixtures.

/// Mime type from a file name. `sbr_set_panes` refuses anything else: the
/// page shows the bytes as a `data:` URL, so the type has to be right.
const MIMES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};

export function mimeOf(path: string): string {
  const ext = String(path ?? "")
    .toLowerCase()
    .split(".")
    .pop();
  const mime = ext ? MIMES[ext] : undefined;
  if (!mime) {
    throw new Error(
      `'${path}' is not an image this plugin can show; use one of ${Object.keys(MIMES).join(", ")}`,
    );
  }
  return mime;
}

/// A 64-bit FNV-1a hash of the base64 payload, as hex, with its length. Used
/// as the `img/` key when the caller did not pass the file's own hash: it only
/// has to be stable and collision-free enough to store one image once.
export function contentId(base64: string): string {
  // FNV-1a over 32-bit halves, because wasm JS has no 64-bit integer maths
  // in plain numbers.
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < base64.length; i++) {
    const c = base64.charCodeAt(i);
    h1 = (h1 ^ c) >>> 0;
    h1 = (h1 * 0x01000193) >>> 0;
    h2 = (h2 + c * (i + 1)) >>> 0;
    h2 = (h2 ^ (h2 >>> 13)) >>> 0;
  }
  const hex = (n: number) => (n >>> 0).toString(16).padStart(8, "0");
  return `b${hex(h1)}${hex(h2)}${base64.length.toString(36)}`;
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// Decode the first `maxBytes` bytes of a base64 payload. Only a prefix is
/// decoded: the headers this module reads sit in the first few hundred bytes,
/// and decoding a megabyte to learn an image's width would be wasteful.
export function base64Prefix(base64: string, maxBytes: number): number[] {
  const out: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < base64.length && out.length < maxBytes; i++) {
    const c = base64[i];
    if (c === "=" || c === "\n" || c === "\r") continue;
    const v = B64.indexOf(c);
    if (v < 0) continue;
    buffer = (buffer << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >> bits) & 0xff);
    }
  }
  return out;
}

/// The pixel size of a PNG, JPEG or GIF, or `{ width: 0, height: 0 }` when the
/// header does not say (a WEBP, or a file this reader does not know). Zero
/// means "unknown": the page then lays the image out at its natural size.
export function imageSize(base64: string): { width: number; height: number } {
  const b = base64Prefix(base64, 65536);
  const unknown = { width: 0, height: 0 };
  if (b.length < 16) return unknown;
  const be32 = (i: number) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
  const be16 = (i: number) => ((b[i] << 8) | b[i + 1]) >>> 0;

  // PNG: an 8-byte signature, then the IHDR chunk with the size at 16.
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
    return { width: be32(16), height: be32(20) };
  }
  // GIF: "GIF87a" / "GIF89a", then the size little-endian at 6.
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) {
    return { width: b[6] | (b[7] << 8), height: b[8] | (b[9] << 8) };
  }
  // JPEG: walk the segments to the first start-of-frame marker.
  if (b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) {
        i++;
        continue;
      }
      const marker = b[i + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        i += 2;
        continue;
      }
      const len = be16(i + 2);
      // SOF0…SOF3, SOF5…SOF7, SOF9…SOF11, SOF13…SOF15 carry the size.
      const isSof =
        marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isSof) return { width: be16(i + 7), height: be16(i + 5) };
      if (len < 2) break;
      i += 2 + len;
    }
  }
  return unknown;
}

/// Share of the pane a 0–1 box covers; all of it when there is none.
export function insideShare(box: readonly number[] | null | undefined): number {
  return box && box.length === 4 ? box[2] * box[3] : 1;
}
