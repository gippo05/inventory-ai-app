import { createHash } from "node:crypto";

import sharp, { type Metadata } from "sharp";

import type {
  AcceptedProductImageType,
  NormalizedProductImage,
  ProductImageNormalizer,
  ProductImageValidationError,
  RawProductImage,
} from "../../application/ports/product-image-normalizer";
import { createSha256Hex } from "../../application/ports/object-storage";
import type { Result } from "../../../../shared/primitives/result";

const DEFAULT_MAX_INPUT_BYTES = 10 * 1_024 * 1_024;
const DEFAULT_MAX_INPUT_DIMENSION = 4_096;
const DEFAULT_MAX_OUTPUT_DIMENSION = 2_000;
const DEFAULT_WEBP_QUALITY = 82;

export interface SharpProductImageNormalizerOptions {
  readonly maximumInputBytes?: number;
  readonly maximumInputDimension?: number;
  readonly maximumOutputDimension?: number;
  readonly webpQuality?: number;
}

const contentTypeBySharpFormat = new Map<string, AcceptedProductImageType>([
  ["jpeg", "image/jpeg"],
  ["png", "image/png"],
  ["webp", "image/webp"],
]);

function error(
  value: ProductImageValidationError,
): Result<never, ProductImageValidationError> {
  return { ok: false, error: value };
}

function hasExceededPixelLimit(value: unknown): boolean {
  return value instanceof Error && /pixel limit|image exceeds/iu.test(value.message);
}

export class SharpProductImageNormalizer implements ProductImageNormalizer {
  private readonly maximumInputBytes: number;
  private readonly maximumInputDimension: number;
  private readonly maximumOutputDimension: number;
  private readonly webpQuality: number;

  constructor(options: SharpProductImageNormalizerOptions = {}) {
    this.maximumInputBytes = options.maximumInputBytes ?? DEFAULT_MAX_INPUT_BYTES;
    this.maximumInputDimension = options.maximumInputDimension ?? DEFAULT_MAX_INPUT_DIMENSION;
    this.maximumOutputDimension = options.maximumOutputDimension ?? DEFAULT_MAX_OUTPUT_DIMENSION;
    this.webpQuality = options.webpQuality ?? DEFAULT_WEBP_QUALITY;

    if (
      !Number.isSafeInteger(this.maximumInputBytes) ||
      this.maximumInputBytes <= 0 ||
      this.maximumInputBytes > DEFAULT_MAX_INPUT_BYTES ||
      !Number.isSafeInteger(this.maximumInputDimension) ||
      this.maximumInputDimension <= 0 ||
      this.maximumInputDimension > DEFAULT_MAX_INPUT_DIMENSION ||
      !Number.isSafeInteger(this.maximumOutputDimension) ||
      this.maximumOutputDimension <= 0 ||
      this.maximumOutputDimension > DEFAULT_MAX_OUTPUT_DIMENSION ||
      !Number.isInteger(this.webpQuality) ||
      this.webpQuality < 1 ||
      this.webpQuality > 100
    ) {
      throw new TypeError("Invalid product image normalization options");
    }
  }

  async normalize(
    input: RawProductImage,
  ): Promise<Result<NormalizedProductImage, ProductImageValidationError>> {
    if (input.bytes.byteLength > this.maximumInputBytes) {
      return error({ code: "PAYLOAD_TOO_LARGE", maximumBytes: this.maximumInputBytes });
    }

    const bytes = Buffer.from(input.bytes);
    const image = sharp(bytes, {
      animated: true,
      failOn: "error",
      limitInputPixels: this.maximumInputDimension * this.maximumInputDimension,
    });

    let metadata: Metadata;
    try {
      metadata = await image.metadata();
    } catch (cause) {
      if (hasExceededPixelLimit(cause)) {
        return error({
          code: "DIMENSIONS_TOO_LARGE",
          maximumDimension: this.maximumInputDimension,
        });
      }
      return error({ code: "CORRUPT_IMAGE" });
    }

    const detectedContentType = contentTypeBySharpFormat.get(metadata.format);
    if (!detectedContentType) {
      return error({ code: "UNSUPPORTED_FORMAT" });
    }
    if (
      input.declaredContentType !== null &&
      input.declaredContentType.toLowerCase() !== detectedContentType
    ) {
      return error({ code: "CONTENT_TYPE_MISMATCH" });
    }
    if ((metadata.pages ?? 1) > 1) {
      return error({ code: "ANIMATED_IMAGE" });
    }
    if (!metadata.width || !metadata.height) {
      return error({ code: "CORRUPT_IMAGE" });
    }
    if (
      metadata.width > this.maximumInputDimension ||
      metadata.height > this.maximumInputDimension
    ) {
      return error({
        code: "DIMENSIONS_TOO_LARGE",
        maximumDimension: this.maximumInputDimension,
      });
    }

    try {
      const output = await image
        .rotate()
        .resize({
          width: this.maximumOutputDimension,
          height: this.maximumOutputDimension,
          fit: "inside",
          withoutEnlargement: true,
        })
        .webp({ quality: this.webpQuality })
        .toBuffer({ resolveWithObject: true });

      const digest = createSha256Hex(createHash("sha256").update(output.data).digest("hex"));
      if (!digest.ok) {
        return error({ code: "NORMALIZATION_FAILED" });
      }

      return {
        ok: true,
        value: {
          bytes: Uint8Array.from(output.data),
          contentType: "image/webp",
          width: output.info.width,
          height: output.info.height,
          byteLength: output.data.byteLength,
          sha256: digest.value,
        },
      };
    } catch {
      return error({ code: "NORMALIZATION_FAILED" });
    }
  }
}
