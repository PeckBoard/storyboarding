// The pane-image helpers: the file type, the content id used as the `img/`
// key, and the pixel size read out of the file header.

import { describe, expect, it } from "vitest";
import { base64Prefix, contentId, imageSize, mimeOf } from "../src/image";
import { PNG_1X1 } from "./fakeHost";

describe("mimeOf", () => {
  it("knows the types the page can show", () => {
    expect(mimeOf("boards/S4-01.png")).toBe("image/png");
    expect(mimeOf("boards/S4-01.JPG")).toBe("image/jpeg");
    expect(mimeOf("a/b/c.jpeg")).toBe("image/jpeg");
    expect(mimeOf("x.webp")).toBe("image/webp");
    expect(mimeOf("x.gif")).toBe("image/gif");
  });

  it("refuses anything else by name", () => {
    expect(() => mimeOf("boards/notes.txt")).toThrow(/is not an image this plugin can show/);
    expect(() => mimeOf("boards/page.pdf")).toThrow(/png, jpg, jpeg, webp, gif/);
  });
});

describe("contentId", () => {
  it("is stable for the same bytes and different for others", () => {
    expect(contentId(PNG_1X1)).toBe(contentId(PNG_1X1));
    expect(contentId(PNG_1X1)).not.toBe(contentId(PNG_1X1 + "A"));
    // It must pass the page route's own sha check.
    expect(contentId(PNG_1X1)).toMatch(/^[A-Za-z0-9_-]{8,128}$/);
  });
});

describe("base64Prefix", () => {
  it("decodes only as many bytes as asked for", () => {
    const bytes = base64Prefix(Buffer.from("hello world").toString("base64"), 5);
    expect(String.fromCharCode(...bytes)).toBe("hello");
  });
});

describe("imageSize", () => {
  it("reads a PNG header", () => {
    expect(imageSize(PNG_1X1)).toEqual({ width: 1, height: 1 });
  });

  it("reads a GIF header", () => {
    const gif = Buffer.concat([
      Buffer.from("GIF89a"),
      Buffer.from([0x20, 0x00, 0x10, 0x00]), // 32 × 16, little-endian
      Buffer.alloc(8),
    ]);
    expect(imageSize(gif.toString("base64"))).toEqual({ width: 32, height: 16 });
  });

  it("reads a JPEG start-of-frame", () => {
    const jpeg = Buffer.concat([
      Buffer.from([0xff, 0xd8]), // SOI
      Buffer.from([0xff, 0xe0, 0x00, 0x04, 0x00, 0x00]), // APP0, length 4
      Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x90, 0x01, 0x40]), // SOF0: 144 × 320
      Buffer.alloc(8),
    ]);
    expect(imageSize(jpeg.toString("base64"))).toEqual({ width: 320, height: 144 });
  });

  it("says it does not know rather than guessing", () => {
    expect(imageSize(Buffer.from("RIFF....WEBPVP8 ").toString("base64"))).toEqual({ width: 0, height: 0 });
    expect(imageSize("")).toEqual({ width: 0, height: 0 });
  });
});
