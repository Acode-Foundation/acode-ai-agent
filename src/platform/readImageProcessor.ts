import type { ImageProcessor } from "@earendil-works/pi-durable/tools";
import { bytesToBase64, normalizeImageMime } from "./promptImages";

export type ReadImageResult =
  | { ok: true; data: string; mimeType: string; hints: string[] }
  | { ok: false; message: string };

/** Turns image bytes into a model attachment, resizing large images first. */
export type ReadImageProcessor = (
  bytes: Uint8Array,
  mimeType: string,
  options: { autoResizeImages: boolean },
) => Promise<ReadImageResult>;

const TARGET_EDGE = 2000;

type DecodedImage = {
  source: CanvasImageSource;
  width: number;
  height: number;
  close?: () => void;
};

/** Browser-backed image processing for the `read` tool. */
export const browserReadImageProcessor: ReadImageProcessor = async (
  bytes,
  suppliedMimeType,
  options,
) => {
  const mimeType = normalizeImageMime(suppliedMimeType);
  if (!mimeType) {
    return { ok: false, message: "[Image omitted: unsupported inline image format.]" };
  }

  const mustConvert = mimeType === "image/bmp";
  if (!options.autoResizeImages && !mustConvert) {
    return { ok: true, data: bytesToBase64(bytes), mimeType, hints: [] };
  }
  if (!canTransformImages()) {
    return mustConvert
      ? { ok: false, message: "[Image omitted: this device could not convert the BMP to PNG.]" }
      : { ok: true, data: bytesToBase64(bytes), mimeType, hints: [] };
  }

  let decoded: DecodedImage | undefined;
  try {
    decoded = await decodeImage(new Blob([toArrayBuffer(bytes)], { type: mimeType }));
    const scale = options.autoResizeImages
      ? Math.min(1, TARGET_EDGE / Math.max(decoded.width, decoded.height))
      : 1;
    if (scale >= 1 && !mustConvert) {
      return { ok: true, data: bytesToBase64(bytes), mimeType, hints: [] };
    }

    const width = Math.max(1, Math.round(decoded.width * scale));
    const height = Math.max(1, Math.round(decoded.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Canvas rendering is unavailable.");
    context.drawImage(decoded.source, 0, 0, width, height);

    const preferredMimeType = outputMimeType(mimeType);
    const encoded = parseDataUrl(canvas.toDataURL(preferredMimeType, 0.82));
    const hints: string[] = [];
    if (encoded.mimeType !== mimeType) {
      hints.push(`[Image converted from ${mimeType} to ${encoded.mimeType}.]`);
    }
    if (width !== decoded.width || height !== decoded.height) {
      const coordinateScale = Math.max(decoded.width / width, decoded.height / height);
      hints.push(
        `[Image: original ${decoded.width}x${decoded.height}, displayed at ${width}x${height}. ` +
          `Multiply coordinates by ${formatScale(coordinateScale)} to map to the original image.]`,
      );
    }
    return { ok: true, data: encoded.data, mimeType: encoded.mimeType, hints };
  } catch {
    return {
      ok: false,
      message: "[Image omitted: could not be decoded or resized for inline display.]",
    };
  } finally {
    decoded?.close?.();
  }
};

/** Formats every provider takes inline; others (BMP) are converted to PNG. */
const INLINE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const JPEG_QUALITIES = [0.85, 0.7, 0.55, 0.4];
const MAX_SHRINKS = 6;

/**
 * Pi's `ImageProcessor` on the WebView's canvas, for fitting images to a model's limits without
 * shipping an image library. An inline-type image within the limits comes back as it is once it
 * decodes; otherwise it is scaled to fit, encoded as PNG (JPEG for JPEG sources, or when the PNG
 * is too large) at falling qualities, then at 3/4 the size at a time until the base64 fits.
 * `undefined` when it cannot be decoded or made to fit.
 */
export const browserImageProcessor: ImageProcessor = {
  async prepare(bytes, suppliedMimeType, limits) {
    const mimeType = normalizeImageMime(suppliedMimeType) ?? suppliedMimeType.toLowerCase();
    const inline = INLINE_TYPES.has(mimeType);
    if (!canTransformImages())
      return inline && base64Size(bytes.byteLength) <= limits.maxBytes
        ? { data: bytesToBase64(bytes), mimeType }
        : undefined;
    let decoded: DecodedImage | undefined;
    try {
      decoded = await decodeImage(new Blob([toArrayBuffer(bytes)], { type: mimeType }));
      const { width: fromWidth, height: fromHeight } = decoded;
      let scale = Math.min(1, limits.maxWidth / fromWidth, limits.maxHeight / fromHeight);
      if (scale >= 1 && inline && base64Size(bytes.byteLength) <= limits.maxBytes)
        return { data: bytesToBase64(bytes), mimeType };
      for (let attempt = 0; attempt <= MAX_SHRINKS; attempt += 1, scale *= 0.75) {
        const width = Math.max(1, Math.round(fromWidth * scale));
        const height = Math.max(1, Math.round(fromHeight * scale));
        // A canvas too large for the WebView fails to allocate: try the next, smaller size.
        const encoded = fitCanvas(decoded.source, mimeType, width, height, limits.maxBytes);
        if (!encoded) continue;
        return {
          data: encoded.data,
          mimeType: encoded.mimeType,
          ...(width !== fromWidth || height !== fromHeight
            ? {
                resized: {
                  from: { width: fromWidth, height: fromHeight },
                  to: { width, height },
                },
              }
            : {}),
          ...(encoded.mimeType !== mimeType ? { convertedFrom: mimeType } : {}),
        };
      }
      return undefined;
    } catch {
      return undefined;
    } finally {
      decoded?.close?.();
    }
  },
};

/**
 * Draw `source` at `width`x`height` and encode it, stopping at the first encoding whose base64
 * fits `maxBytes`: PNG first for non-JPEG sources, then JPEG at falling qualities. JPEG has no
 * alpha, so transparent areas are put on white before the JPEG encodes. `undefined` when nothing
 * fits or the canvas cannot be made at this size.
 */
function fitCanvas(
  source: CanvasImageSource,
  mimeType: string,
  width: number,
  height: number,
  maxBytes: number,
): { data: string; mimeType: string } | undefined {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) return undefined;
  context.drawImage(source, 0, 0, width, height);
  const encode = (type: string, quality?: number) => {
    try {
      const encoded = parseDataUrl(canvas.toDataURL(type, quality));
      return encoded.data.length <= maxBytes ? encoded : undefined;
    } catch {
      // "data:," when the canvas could not be allocated.
      return undefined;
    }
  };
  if (mimeType !== "image/jpeg") {
    const png = encode("image/png");
    if (png) return png;
    context.globalCompositeOperation = "destination-over";
    context.fillStyle = "#fff";
    context.fillRect(0, 0, width, height);
    context.globalCompositeOperation = "source-over";
  }
  for (const quality of JPEG_QUALITIES) {
    const jpeg = encode("image/jpeg", quality);
    if (jpeg) return jpeg;
  }
  return undefined;
}

function base64Size(byteLength: number): number {
  return Math.ceil(byteLength / 3) * 4;
}

function canTransformImages(): boolean {
  return (
    typeof document !== "undefined" &&
    typeof document.createElement === "function" &&
    (typeof createImageBitmap === "function" || typeof Image !== "undefined")
  );
}

async function decodeImage(blob: Blob): Promise<DecodedImage> {
  if (typeof createImageBitmap === "function") {
    const bitmap = await createImageBitmap(blob);
    return {
      source: bitmap,
      width: bitmap.width,
      height: bitmap.height,
      close: () => bitmap.close(),
    };
  }

  const url = URL.createObjectURL(blob);
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const element = new Image();
      element.onload = () => resolve(element);
      element.onerror = () => reject(new Error("Could not decode image."));
      element.src = url;
    });
    return {
      source: image,
      width: image.naturalWidth || image.width,
      height: image.naturalHeight || image.height,
    };
  } finally {
    URL.revokeObjectURL(url);
  }
}

function outputMimeType(input: string): string {
  if (input === "image/jpeg") return "image/jpeg";
  if (input === "image/webp") return "image/webp";
  return "image/png";
}

function parseDataUrl(value: string): { data: string; mimeType: string } {
  const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.*)$/.exec(value);
  if (!match) throw new Error("Canvas returned invalid image data.");
  return { mimeType: match[1].toLowerCase(), data: match[2] };
}

function formatScale(value: number): string {
  return value
    .toFixed(2)
    .replace(/\.00$/, "")
    .replace(/(\.\d)0$/, "$1");
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}
