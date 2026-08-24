import { asc, eq } from "drizzle-orm";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { Sql } from "postgres";

import type { TransactionContext } from "../../../shared/primitives/transaction";
import type {
  InsertProductImageInput,
  PersistedProductImage,
  ProductImageRepository,
  ProductImageRepositoryFactory,
} from "../application/commands/upload-product-image";
import { asProductId, asProductImageId } from "../domain/identifiers";
import { createObjectKey } from "../application/ports/object-storage";
import { catalogSchema, productImages } from "./schema";

type CatalogDatabase = PostgresJsDatabase<typeof catalogSchema>;

export class DrizzleProductImageRepository implements ProductImageRepository {
  constructor(private readonly transaction: TransactionContext) {}

  async lockProduct(businessId: InsertProductImageInput["businessId"], productId: InsertProductImageInput["productId"]): Promise<boolean> {
    const rows = await this.transaction.query(
      `select id
       from public.products
       where id = $1::uuid
         and business_id = $2::uuid
         and public.current_user_has_any_business_role(
           business_id,
           array['OWNER', 'MANAGER']::public.business_membership_role[]
         )
       for update`,
      [productId, businessId],
    );
    return rows.length === 1;
  }

  async listImages(productId: InsertProductImageInput["productId"]): Promise<readonly PersistedProductImage[]> {
    const rows = await this.db
      .select({
        id: productImages.id,
        productId: productImages.productId,
        objectKey: productImages.objectKey,
        sortOrder: productImages.sortOrder,
        isPrimary: productImages.isPrimary,
      })
      .from(productImages)
      .where(eq(productImages.productId, productId))
      .orderBy(asc(productImages.sortOrder));

    return rows.map((row) => {
      const key = createObjectKey(row.objectKey);
      if (!key.ok) throw new Error("Persisted ProductImage object key is invalid");
      return {
        id: asProductImageId(row.id),
        productId: asProductId(row.productId),
        objectKey: key.value,
        sortOrder: row.sortOrder,
        isPrimary: row.isPrimary,
      };
    });
  }

  async clearPrimary(productId: InsertProductImageInput["productId"]): Promise<void> {
    await this.db
      .update(productImages)
      .set({ isPrimary: false })
      .where(eq(productImages.productId, productId));
  }

  async insertImage(input: InsertProductImageInput): Promise<PersistedProductImage> {
    const rows = await this.db
      .insert(productImages)
      .values({
        id: input.id,
        businessId: input.businessId,
        productId: input.productId,
        objectKey: input.objectKey,
        contentType: input.contentType,
        byteLength: BigInt(input.byteLength),
        width: input.width,
        height: input.height,
        sha256: input.sha256,
        sortOrder: input.sortOrder,
        isPrimary: input.isPrimary,
      })
      .returning({
        id: productImages.id,
        productId: productImages.productId,
        objectKey: productImages.objectKey,
        sortOrder: productImages.sortOrder,
        isPrimary: productImages.isPrimary,
      });
    const row = rows[0];
    if (!row) throw new Error("Catalog repository did not receive the created ProductImage");
    const key = createObjectKey(row.objectKey);
    if (!key.ok) throw new Error("Created ProductImage object key is invalid");
    return {
      id: asProductImageId(row.id),
      productId: asProductId(row.productId),
      objectKey: key.value,
      sortOrder: row.sortOrder,
      isPrimary: row.isPrimary,
    };
  }

  private get db(): CatalogDatabase {
    return drizzle(this.transaction.driver as Sql, { schema: catalogSchema });
  }
}

export class DrizzleProductImageRepositoryFactory implements ProductImageRepositoryFactory {
  forTransaction(context: TransactionContext): DrizzleProductImageRepository {
    return new DrizzleProductImageRepository(context);
  }
}
