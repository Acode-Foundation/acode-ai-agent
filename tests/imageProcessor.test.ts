import { DEFAULT_IMAGE_LIMITS } from "@earendil-works/pi-durable/tools";
import { describe, expect, it } from "vitest";
import { browserImageProcessor } from "../src/platform/readImageProcessor";

const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

describe("browser image processor without a canvas", () => {
  it("passes an inline image within the limits through", async () => {
    const prepared = await browserImageProcessor.prepare(png, "image/png", DEFAULT_IMAGE_LIMITS);
    expect(prepared).toEqual({ data: "iVBORw0KGgoBAgME", mimeType: "image/png" });
  });

  it("leaves out an image it cannot shrink or convert", async () => {
    const small = { ...DEFAULT_IMAGE_LIMITS, maxBytes: 8 };
    expect(await browserImageProcessor.prepare(png, "image/png", small)).toBeUndefined();
    expect(
      await browserImageProcessor.prepare(png, "image/bmp", DEFAULT_IMAGE_LIMITS),
    ).toBeUndefined();
  });
});
