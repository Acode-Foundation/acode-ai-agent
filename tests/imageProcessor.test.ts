import { DEFAULT_IMAGE_LIMITS } from "@earendil-works/pi-durable/tools";
import { afterEach, describe, expect, it, vi } from "vitest";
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

type Encoder = (type: string, quality: number | undefined, width: number) => string;

/**
 * A fake WebView canvas. Each canvas logs its draws, fills and encodes to `log`; `encode` decides
 * what an encode returns, and `allocates(width)` whether a canvas of that width gets a context.
 */
function stubCanvas(options: { encode: Encoder; allocates?: (width: number) => boolean }) {
  const log: string[] = [];
  vi.stubGlobal("createImageBitmap", async () => ({ width: 1000, height: 500, close: vi.fn() }));
  vi.stubGlobal("document", {
    createElement: () => {
      const canvas = {
        width: 0,
        height: 0,
        getContext: () => {
          if (options.allocates && !options.allocates(canvas.width)) {
            log.push(`no context at ${canvas.width}`);
            return null;
          }
          return {
            globalCompositeOperation: "source-over",
            fillStyle: "",
            drawImage: () => log.push(`draw ${canvas.width}x${canvas.height}`),
            fillRect() {
              log.push(`fill ${this.fillStyle} ${this.globalCompositeOperation}`);
            },
          };
        },
        toDataURL: (type: string, quality?: number) => {
          log.push(`encode ${type}${quality === undefined ? "" : ` ${quality}`}`);
          return options.encode(type, quality, canvas.width);
        },
      };
      return canvas;
    },
  });
  return log;
}

const limits = { maxWidth: 2000, maxHeight: 2000, maxBytes: 10 };
const fits = (type: string) => `data:${type};base64,small`;
const tooBig = (type: string) => `data:${type};base64,${"x".repeat(50)}`;

describe("browser image processor on a canvas", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("stops at the first encoding that fits", async () => {
    const log = stubCanvas({ encode: fits });
    const prepared = await browserImageProcessor.prepare(png, "image/png", limits);
    expect(prepared).toEqual({ data: "small", mimeType: "image/png" });
    expect(log).toEqual(["draw 1000x500", "encode image/png"]);
  });

  it("puts transparent pixels on white before falling back to JPEG", async () => {
    const log = stubCanvas({
      encode: (type, quality) =>
        type === "image/jpeg" && quality === 0.7 ? fits(type) : tooBig(type),
    });
    const prepared = await browserImageProcessor.prepare(png, "image/png", limits);
    expect(prepared).toEqual({ data: "small", mimeType: "image/jpeg", convertedFrom: "image/png" });
    expect(log).toEqual([
      "draw 1000x500",
      "encode image/png",
      "fill #fff destination-over",
      "encode image/jpeg 0.85",
      "encode image/jpeg 0.7",
    ]);
  });

  it("does not fill a JPEG source, which has no transparency", async () => {
    const log = stubCanvas({ encode: fits });
    await browserImageProcessor.prepare(png, "image/jpeg", limits);
    expect(log).toEqual(["draw 1000x500", "encode image/jpeg 0.85"]);
  });

  it("tries a smaller size when the canvas cannot be allocated", async () => {
    const log = stubCanvas({ encode: fits, allocates: (width) => width < 1000 });
    const prepared = await browserImageProcessor.prepare(png, "image/png", limits);
    expect(prepared).toEqual({
      data: "small",
      mimeType: "image/png",
      resized: { from: { width: 1000, height: 500 }, to: { width: 750, height: 375 } },
    });
    expect(log).toEqual(["no context at 1000", "draw 750x375", "encode image/png"]);
  });

  it("tries a smaller size when the canvas returns empty data", async () => {
    const log = stubCanvas({ encode: (type, _q, width) => (width < 1000 ? fits(type) : "data:,") });
    const prepared = await browserImageProcessor.prepare(png, "image/png", limits);
    expect(prepared).toMatchObject({ data: "small", resized: { to: { width: 750, height: 375 } } });
    expect(log.filter((line) => line.startsWith("draw"))).toEqual([
      "draw 1000x500",
      "draw 750x375",
    ]);
  });
});
