# Catalog Product Media - Sprint 1

Product media is stored in a private Cloudflare R2 bucket behind the Catalog
application's provider-neutral `ObjectStorage` port. ProductImage rows persist
the immutable tenant-aware object key and normalized metadata; they never
persist an R2 endpoint, bucket URL, presigned URL, access key, or secret.

## Request flow

1. Consume the trusted ExecutionContext already resolved from verified
   Supabase Auth and authoritative Organization membership, and require the
   Catalog-management capability. Request/body role values are never authority.
2. Validate and normalize JPEG, PNG, or WebP input outside a database transaction.
3. Generate an immutable key from Business, Product, and ProductImage IDs.
4. upload normalized WebP bytes with `putIfAbsent` outside a database transaction.
5. Begin a short actor-scoped transaction, lock the Product row, re-read the
   ProductImage collection, re-check OWNER/MANAGER authority, and enforce the
   eight-image/order/primary rules.
6. Persist ProductImage metadata and commit.
7. If step 5 or 6 fails, compensating-delete the uploaded object.

No PostgreSQL transaction or Product lock spans Sharp processing or an R2 call.

Authenticated/browser database access is read-only for ProductImage. Only the
server-only `inventory_app` role may mutate image metadata, so callers cannot
bypass normalization, object upload, or compensation. Products and Bundles are
archived rather than hard-deleted. Tenant deletion is rejected while any
ProductImage remains; an eventual deletion workflow must remove R2 objects and
their metadata before deleting the Business.

## R2 provisioning

Provision the bucket and a least-privilege R2 API token outside the repository.
Supply the account ID, bucket, access-key ID, and secret to the server runtime's
secret/configuration system. Construct an AWS SDK v3 `S3Client` with region
`auto` and endpoint `https://<account-id>.r2.cloudflarestorage.com`, then inject
it into `CloudflareR2ObjectStorage`. Do not place real values in source,
`.env.example`, tests, logs, browser bundles, or agent prompts.

The adapter uses conditional `PutObject`, `HeadObject`, `DeleteObject`, and
short-lived signed `GetObject` URLs. Signed URLs are bearer credentials and
must not be logged or persisted.

## Validation and CI

The Sharp adapter enforces the approved DG-001 limits. WebP quality 82 is a
configurable implementation default, not a permanent domain invariant.

Default validation uses `InMemoryObjectStorage`, an injected mocked S3 command
sender, and locally generated Sharp fixtures. CI and `npm run validate` require
no Cloudflare account, bucket, network access, or production credential.
