/// <reference types="node" />

import { constants, promises as fs } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve as resolvePath } from "node:path";

import {
  BarcodeFormat,
  BinaryBitmap,
  DecodeHintType,
  GlobalHistogramBinarizer,
  HybridBinarizer,
  MultiFormatReader,
  RGBLuminanceSource,
  type Result,
} from "@zxing/library";
import sharp from "sharp";

import { getConfig } from "./config.js";

export interface ImageInput {
  image_path?: string | undefined;
  image_base64?: string | undefined;
  image_data_uri?: string | undefined;
  image_mime_type?: string | undefined;
}

export interface DecodedBarcode {
  text: string;
  format: string;
  confidence: number;
  rotation_degrees: number;
}

export interface DecodeBarcodeImageResult {
  ok: boolean;
  image: {
    source: "path" | "base64" | "data_uri";
    mime_type?: string;
    width?: number;
    height?: number;
  };
  barcodes: DecodedBarcode[];
  warnings: string[];
  fallback?: ImageFallbackGuidance;
  next_actions?: string[];
}

export interface ImageFallbackGuidance {
  reason: "barcode_not_decoded";
  agent_next_steps: string[];
  accepted_alternatives: string[];
}

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_DECODE_DIMENSION = 1600;
const BARCODE_FORMATS = [
  BarcodeFormat.EAN_13,
  BarcodeFormat.EAN_8,
  BarcodeFormat.UPC_A,
  BarcodeFormat.UPC_E,
  BarcodeFormat.CODE_128,
  BarcodeFormat.CODE_39,
  BarcodeFormat.CODE_93,
  BarcodeFormat.ITF,
  BarcodeFormat.QR_CODE,
];

export async function decodeBarcodeImage(input: ImageInput): Promise<DecodeBarcodeImageResult> {
  const image = await loadImage(input);
  const warnings: string[] = [];

  try {
    for (const rotation of [0, 90, 180, 270]) {
      const raster = await rasterize(image.buffer, rotation);
      const decoded = tryDecode(raster.data, raster.width, raster.height, rotation);
      if (decoded !== undefined) {
        return {
          ok: true,
          image: {
            source: image.source,
            ...(image.mime_type === undefined ? {} : { mime_type: image.mime_type }),
            width: raster.width,
            height: raster.height,
          },
          barcodes: [decoded],
          warnings,
        };
      }
    }
  } catch (error) {
    throw new Error(
      `Image input could not be decoded as an image: ${(error as Error).message}. ` +
        "Provide a valid image_path, image_base64, or image_data_uri containing PNG, JPEG, WebP, or SVG image bytes.",
    );
  }

  const fallback = barcodeImageFallbackGuidance();
  warnings.push("No barcode could be decoded from the image. Ask for a sharper, flatter photo with the full barcode and printed digits visible.");
  return {
    ok: false,
    image: {
      source: image.source,
      ...(image.mime_type === undefined ? {} : { mime_type: image.mime_type }),
    },
    barcodes: [],
    warnings,
    fallback,
    next_actions: fallback.agent_next_steps,
  };
}

export function barcodeImageFallbackGuidance(): ImageFallbackGuidance {
  return {
    reason: "barcode_not_decoded",
    agent_next_steps: [
      "Ask the user for a sharper, flatter photo where the full barcode and printed digits are visible.",
      "If the barcode remains unreadable, ask the user to type the digits and call nourish_lookup_barcode.",
      "If only the front label or nutrition facts are readable, OCR them and call nourish_analyze_food_image with product_name and nutrition_label_text.",
      "For unpackaged meals, describe visible foods and portions, then call nourish_analyze_food_image with detected_items or image_description.",
    ],
    accepted_alternatives: [
      "typed barcode digits",
      "product_name plus nutrition_label_text",
      "detected_items with portions",
      "image_description for a meal photo",
    ],
  };
}

// Inspect and read one descriptor. A changing file cannot make us allocate
// more than the checked size plus a single byte used to detect growth.
async function readBoundedImage(safePath: string): Promise<Buffer> {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const file = await fs.open(safePath, flags);
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error("image_path must point to a regular file.");
    if (stat.size === 0) throw new Error("Image input is empty.");
    if (stat.size > MAX_IMAGE_BYTES) {
      throw new Error("Image input is too large. Maximum supported size is " + MAX_IMAGE_BYTES + " bytes.");
    }
    const buffer = Buffer.alloc(stat.size + 1);
    let used = 0;
    while (used < buffer.length) {
      const { bytesRead } = await file.read(buffer, used, buffer.length - used, used);
      if (bytesRead === 0) break;
      used += bytesRead;
    }
    if (used !== stat.size) throw new Error("Image changed while reading. Please try again.");
    return buffer.subarray(0, used);
  } finally {
    await file.close();
  }
}

async function loadImage(input: ImageInput): Promise<{
  buffer: Buffer;
  source: DecodeBarcodeImageResult["image"]["source"];
  mime_type?: string;
}> {
  const provided = [input.image_path, input.image_base64, input.image_data_uri].filter(
    (value) => value !== undefined && value.trim().length > 0,
  );
  if (provided.length !== 1) {
    throw new Error("Provide exactly one of image_path, image_base64, or image_data_uri.");
  }

  if (input.image_path !== undefined && input.image_path.trim().length > 0) {
    // B3 fix: image_path used to accept ANY filesystem path. A malicious agent
    // (or a label name flowing back from OFF) could read ~/.ssh/id_rsa or
    // similar before sharp errored out. We now require the resolved path to
    // sit under one of these allowed roots:
    //   - ~/.wellness-nourish/ (or NOURISH_LOCAL_DIR)
    //   - the OS temp dir (where downloads from messengers usually land)
    //   - NOURISH_IMAGE_DIR if explicitly configured by the user
    const safePath = await resolveSafeImagePath(input.image_path.trim());
    const buffer = await readBoundedImage(safePath);
    return {
      buffer,
      source: "path",
      ...(input.image_mime_type === undefined ? {} : { mime_type: input.image_mime_type }),
    };
  }

  if (input.image_data_uri !== undefined && input.image_data_uri.trim().length > 0) {
    const match = input.image_data_uri.match(/^data:([^;,]+);base64,(.+)$/s);
    if (!match?.[2]) {
      throw new Error("image_data_uri must be a base64 data URI.");
    }
    const buffer = Buffer.from(match[2], "base64");
    const mime_type = match[1] ?? "application/octet-stream";
    assertImageSize(buffer);
    return {
      buffer,
      source: "data_uri",
      mime_type,
    };
  }

  const buffer = Buffer.from((input.image_base64 ?? "").replace(/\s+/g, ""), "base64");
  assertImageSize(buffer);
  return {
    buffer,
    source: "base64",
    ...(input.image_mime_type === undefined ? {} : { mime_type: input.image_mime_type }),
  };
}

async function rasterize(buffer: Buffer, rotation: number): Promise<{
  data: Uint8ClampedArray;
  width: number;
  height: number;
}> {
  const pipeline = sharp(buffer, { limitInputPixels: 24_000_000 })
    .rotate(rotation)
    .resize({
      width: MAX_DECODE_DIMENSION,
      height: MAX_DECODE_DIMENSION,
      fit: "inside",
      withoutEnlargement: true,
    })
    .grayscale()
    .raw();
  const { data, info } = await pipeline.toBuffer({ resolveWithObject: true });

  return {
    data: new Uint8ClampedArray(data),
    width: info.width,
    height: info.height,
  };
}

function tryDecode(
  luminance: Uint8ClampedArray,
  width: number,
  height: number,
  rotation: number,
): DecodedBarcode | undefined {
  const source = new RGBLuminanceSource(luminance, width, height);
  const inverted = source.invert();
  const sources = [source, inverted];

  for (const current of sources) {
    for (const binarizer of [HybridBinarizer, GlobalHistogramBinarizer]) {
      const reader = buildReader();
      try {
        const result = reader.decode(new BinaryBitmap(new binarizer(current)));
        return barcodeFromResult(result, rotation);
      } catch {
        continue;
      } finally {
        reader.reset();
      }
    }
  }

  return undefined;
}

function buildReader(): MultiFormatReader {
  const reader = new MultiFormatReader();
  const hints = new Map();
  hints.set(DecodeHintType.POSSIBLE_FORMATS, BARCODE_FORMATS);
  hints.set(DecodeHintType.TRY_HARDER, true);
  reader.setHints(hints);
  return reader;
}

function barcodeFromResult(result: Result, rotation: number): DecodedBarcode {
  return {
    text: result.getText(),
    format: BarcodeFormat[result.getBarcodeFormat()],
    confidence: 0.9,
    rotation_degrees: rotation,
  };
}

function assertImageSize(buffer: Buffer): void {
  if (buffer.byteLength === 0) {
    throw new Error("Image input is empty.");
  }

  if (buffer.byteLength > MAX_IMAGE_BYTES) {
    throw new Error(`Image input is too large. Maximum supported size is ${MAX_IMAGE_BYTES} bytes.`);
  }
}

function expandHome(path: string): string {
  if (path === "~") {
    return homedir();
  }

  if (path.startsWith("~/")) {
    return join(homedir(), path.slice(2));
  }

  return path;
}

/**
 * B3 fix: validate that an `image_path` resolves to a file under one of the
 * allowed roots. Without this, a malicious agent could read arbitrary files
 * (e.g. `~/.ssh/id_rsa`) by passing the path here.
 *
 * Allowed roots:
 *   - `NOURISH_LOCAL_DIR` (default `~/.wellness-nourish/`)
 *   - the OS temp dir (where Telegram / Hermes commonly drop downloads)
 *   - `NOURISH_IMAGE_DIR` if explicitly configured
 *
 * The `..` check is on the raw input string (catches `../../../etc/passwd`)
 * AND on the resolved path (catches symlink-style escape attempts).
 */
async function resolveSafeImagePath(rawPath: string): Promise<string> {
  if (rawPath.includes("\0")) {
    throw new Error("image_path contains a null byte and is rejected.");
  }

  const expanded = expandHome(rawPath);
  const resolved = resolvePath(expanded);

  const allowedRoots = await collectAllowedImageRoots();
  const canonicalPath = await canonicalizeExistingPath(resolved);
  const isAllowed = allowedRoots.some((root) => isUnder(canonicalPath, root));

  if (!isAllowed) {
    throw new Error(
      `image_path must resolve to a file under one of: ${allowedRoots.join(", ")}. ` +
        `Got: ${canonicalPath}. Set NOURISH_IMAGE_DIR to whitelist a different directory, ` +
        `or move the image into ~/.wellness-nourish/ or the OS temp dir.`,
    );
  }

  return canonicalPath;
}

async function collectAllowedImageRoots(): Promise<string[]> {
  const roots = new Set<string>();
  // The local dir is always allowed.
  try {
    roots.add(resolvePath(getConfig().local_dir));
  } catch {
    // getConfig is generally safe but defensive: don't crash here.
  }
  roots.add(resolvePath(tmpdir()));
  const explicit = process.env.NOURISH_IMAGE_DIR?.trim();
  if (explicit !== undefined && explicit.length > 0) {
    roots.add(resolvePath(expandHome(explicit)));
  }
  return Promise.all([...roots].map(canonicalizeExistingPath));
}

async function canonicalizeExistingPath(path: string): Promise<string> {
  const missingSegments: string[] = [];
  let current = path;

  try {
    return await fs.realpath(current);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  while (true) {
    const parent = dirname(current);
    if (parent === current) {
      return resolvePath(path);
    }

    missingSegments.unshift(basename(current));
    current = parent;

    try {
      const canonicalParent = await fs.realpath(current);
      return join(canonicalParent, ...missingSegments);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

function isUnder(target: string, root: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel));
}
