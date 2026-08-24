import type { Result } from "../../../../shared/primitives/result";

import type { Sha256Hex } from "./object-storage";

export type AcceptedProductImageType = "image/jpeg" | "image/png" | "image/webp";

export interface RawProductImage {
  readonly bytes: Uint8Array;
  readonly declaredContentType: string | null;
}

export interface NormalizedProductImage {
  readonly bytes: Uint8Array;
  readonly contentType: "image/webp";
  readonly width: number;
  readonly height: number;
  readonly byteLength: number;
  readonly sha256: Sha256Hex;
}

export type ProductImageValidationError =
  | { readonly code: "UNSUPPORTED_FORMAT" }
  | { readonly code: "CONTENT_TYPE_MISMATCH" }
  | { readonly code: "ANIMATED_IMAGE" }
  | { readonly code: "PAYLOAD_TOO_LARGE"; readonly maximumBytes: number }
  | { readonly code: "DIMENSIONS_TOO_LARGE"; readonly maximumDimension: number }
  | { readonly code: "CORRUPT_IMAGE" }
  | { readonly code: "NORMALIZATION_FAILED" };

export interface ProductImageNormalizer {
  normalize(
    input: RawProductImage,
  ): Promise<Result<NormalizedProductImage, ProductImageValidationError>>;
}
