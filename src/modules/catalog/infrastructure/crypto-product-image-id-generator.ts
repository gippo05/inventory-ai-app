import { randomUUID } from "node:crypto";

import type { ProductImageIdGenerator } from "../application/commands/upload-product-image";
import { asProductImageId, type ProductImageId } from "../domain/identifiers";

export class CryptoProductImageIdGenerator implements ProductImageIdGenerator {
  next(): ProductImageId {
    return asProductImageId(randomUUID());
  }
}
