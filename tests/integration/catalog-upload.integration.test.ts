import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  DrizzleProductImageRepositoryFactory,
  InMemoryObjectStorage,
  UploadProductImage,
  asProductId,
  asProductImageId,
  createObjectKey,
  createSha256Hex,
  type ObjectKey,
  type ProductImageId,
  type ProductImageNormalizer,
} from "../../src/modules/catalog";
import { asActorId, asBusinessId, asLocationId, asMembershipId } from "../../src/shared/primitives/identifiers";
import {
  createDatabaseConnection,
  createVerifiedRuntimeDatabaseConnection,
  type DatabaseConnection,
} from "../../src/shared/infrastructure/database/client";
import { DrizzleTransactionManager } from "../../src/shared/infrastructure/database/transaction-manager";

function expectObjectKey(rawKey: string): ObjectKey {
  const result = createObjectKey(rawKey);
  if (!result.ok) throw new Error("Invalid expected integration object key");
  return result.value;
}

type HeadEntry = Awaited<ReturnType<InMemoryObjectStorage["head"]>>;

function isPresentHead(entry: HeadEntry): boolean {
  return entry.ok && entry.value !== null;
}

function isMissingHead(entry: HeadEntry): boolean {
  return entry.ok && entry.value === null;
}

describe("Catalog upload orchestration with PostgreSQL", () => {
  let admin: DatabaseConnection | undefined;
  let runtime: DatabaseConnection | undefined;
  let runtimeRole = "";
  const actorId = asActorId(randomUUID());
  const businessId = asBusinessId(randomUUID());
  const productId = asProductId(randomUUID());
  const concurrentProductId = asProductId(randomUUID());
  const sha = createSha256Hex("b".repeat(64));
  if (!sha.ok) throw new Error("Invalid integration-test SHA");
  const shaValue = sha.value;

  function database(): DatabaseConnection {
    if (!admin) throw new Error("Catalog upload admin DB is unavailable");
    return admin;
  }

  function runtimeDatabase(): DatabaseConnection {
    if (!runtime) throw new Error("Catalog upload runtime DB is unavailable");
    return runtime;
  }

  const normalizer: ProductImageNormalizer = {
    normalize: () => Promise.resolve({
      ok: true,
      value: {
        bytes: Uint8Array.from([1, 2, 3]),
        contentType: "image/webp",
        width: 3,
        height: 1,
        byteLength: 3,
        sha256: shaValue,
      },
    }),
  };

  beforeAll(async () => {
    admin = createDatabaseConnection(undefined, { max: 2 });
    try {
      await admin.sql`
        insert into auth.users (id, aud, role, email, email_confirmed_at, created_at, updated_at, raw_app_meta_data, raw_user_meta_data)
        values (${actorId}::uuid, 'authenticated', 'authenticated', ${`catalog-upload-${actorId}@example.test`}, now(), now(), now(), '{}'::jsonb, '{}'::jsonb)
      `;
      await admin.sql`
        insert into public.businesses (id, name, created_by)
        values (${businessId}::uuid, 'Catalog Upload Business', ${actorId}::uuid)
      `;
      await admin.sql.begin(async (client) => {
        await client`select set_config('request.jwt.claim.sub', ${actorId}, true)`;
        await client`
          insert into public.business_memberships (business_id, user_id, role, is_active)
          values (${businessId}::uuid, ${actorId}::uuid, 'OWNER', true)
        `;
      });
      await admin.sql.begin(async (client) => {
        await client`select set_config('request.jwt.claim.sub', ${actorId}, true)`;
        await client`
          insert into public.products (id, business_id, sku, sku_normalized, name, category)
          values
            (${productId}::uuid, ${businessId}::uuid, 'UPLOAD-ONE', 'ignored', 'Upload One', 'General'),
            (${concurrentProductId}::uuid, ${businessId}::uuid, 'UPLOAD-CONCURRENT', 'ignored', 'Upload Concurrent', 'General')
        `;
      });

      runtimeRole = `catalog_upload_runtime_${randomUUID().replaceAll("-", "")}`;
      const password = randomUUID();
      await admin.sql.unsafe(`create role ${runtimeRole} login nosuperuser nocreatedb nocreaterole noinherit noreplication nobypassrls password '${password}'`);
      await admin.sql.unsafe(`grant inventory_app to ${runtimeRole} with inherit false, set true`);
      runtime = await createVerifiedRuntimeDatabaseConnection(
        `postgresql://${runtimeRole}:${password}@127.0.0.1:54322/postgres`,
        { max: 2 },
      );
    } catch {
      await runtime?.close();
      runtime = undefined;
      if (runtimeRole) await admin.sql.unsafe(`drop role if exists ${runtimeRole}`);
      await admin.sql`delete from public.businesses where id = ${businessId}::uuid`;
      await admin.sql`delete from auth.users where id = ${actorId}::uuid`;
      await admin.close();
      admin = undefined;
      throw new Error("Local PostgreSQL Catalog upload setup failed");
    }
  });

  afterAll(async () => {
    if (!admin) return;
    await runtime?.close();
    runtime = undefined;
    await admin.sql`delete from public.product_images where business_id = ${businessId}::uuid`;
    await admin.sql`delete from public.businesses where id = ${businessId}::uuid`;
    await admin.sql`delete from auth.users where id = ${actorId}::uuid`;
    if (runtimeRole) await admin.sql.unsafe(`drop role if exists ${runtimeRole}`);
    await admin.close();
    admin = undefined;
  });

  function uploader(storage: InMemoryObjectStorage, ids: ProductImageId[]): UploadProductImage {
    return new UploadProductImage(
      { getExecutionContext: () => Promise.resolve({
        actorId,
        businessId,
        locationId: asLocationId("77777777-7777-7777-7777-777777777777"),
        membershipId: asMembershipId("88888888-8888-8888-8888-888888888888"),
        role: "OWNER",
      }) },
      normalizer,
      storage,
      new DrizzleTransactionManager(runtimeDatabase()),
      new DrizzleProductImageRepositoryFactory(),
      { next: () => {
        const next = ids.shift();
        if (!next) throw new Error("ProductImage ID queue exhausted");
        return next;
      } },
    );
  }

  it("persists the first normalized image as primary through the caller-owned actor transaction", async () => {
    const imageId = asProductImageId(randomUUID());
    const storage = new InMemoryObjectStorage();
    const result = await uploader(storage, [imageId]).execute({
      businessId,
      productId,
      image: { bytes: Uint8Array.from([9]), declaredContentType: "image/png" },
    });
    expect(result.image).toMatchObject({ id: imageId, productId, sortOrder: 0, isPrimary: true });

    const rows = await database().sql`
      select object_key, content_type, byte_length, width, height, sha256, sort_order, is_primary
      from public.product_images where id = ${imageId}::uuid
    `;
    expect(rows).toEqual([{
      object_key: result.image.objectKey,
      content_type: "image/webp",
      byte_length: "3",
      width: 3,
      height: 1,
      sha256: shaValue,
      sort_order: 0,
      is_primary: true,
    }]);
  });

  it("allows only the eighth concurrent upload and compensates the losing ninth object", async () => {
    await database().sql.begin(async (transaction) => {
      for (let position = 0; position < 7; position += 1) {
        const imageId = randomUUID();
        await transaction.unsafe(
          `insert into public.product_images (
            id, business_id, product_id, object_key, content_type, byte_length,
            width, height, sha256, sort_order, is_primary
          ) values ($1::uuid, $2::uuid, $3::uuid, $4, 'image/webp', 3, 3, 1, $5, $6, $7)`,
          [
            imageId,
            businessId,
            concurrentProductId,
            `business/${businessId}/catalog/products/${concurrentProductId}/images/${imageId}.webp`,
            shaValue,
            position,
            position === 0,
          ],
        );
      }
    });

    const firstId = asProductImageId(randomUUID());
    const secondId = asProductImageId(randomUUID());
    const storage = new InMemoryObjectStorage();
    const useCase = uploader(storage, [firstId, secondId]);
    const attempts = await Promise.allSettled([
      useCase.execute({ businessId, productId: concurrentProductId, image: { bytes: Uint8Array.from([1]), declaredContentType: "image/png" } }),
      useCase.execute({ businessId, productId: concurrentProductId, image: { bytes: Uint8Array.from([2]), declaredContentType: "image/png" } }),
    ]);
    expect(attempts.filter((attempt) => attempt.status === "fulfilled")).toHaveLength(1);
    expect(attempts.filter((attempt) => attempt.status === "rejected")).toHaveLength(1);
    const rejected = attempts.find((attempt) => attempt.status === "rejected");
    expect(rejected).toMatchObject({ reason: { code: "IMAGE_LIMIT_REACHED" } });

    const finalCount = await database().sql`
      select count(*)::int as count from public.product_images where product_id = ${concurrentProductId}::uuid
    `;
    expect(finalCount).toEqual([{ count: 8 }]);

    const keys = [firstId, secondId].map((id) =>
      expectObjectKey(`business/${businessId}/catalog/products/${concurrentProductId}/images/${id}.webp`),
    );
    const stored = await Promise.all(keys.map((key) => storage.head(key)));
    expect(stored.filter((entry) => isPresentHead(entry))).toHaveLength(1);
    expect(stored.filter((entry) => isMissingHead(entry))).toHaveLength(1);
  });
});
