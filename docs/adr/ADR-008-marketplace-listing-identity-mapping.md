# ADR-008 - Marketplace Listing Identity Mapping

Status: **Accepted / Frozen**  
Date: **2026-08-20**

## Decision

An external order line may affect inventory only after resolving through a tenant-scoped MarketplaceListingMapping.

Seller SKU is the preferred bootstrap signal and may generate exact-match suggestions, especially where the merchant intentionally reuses internal SKUs across marketplaces. After confirmation, permanent mapping identity uses MarketplaceConnection + provider-issued external item/SKU/model identifiers.

Product-name/fuzzy matching may assist review but may never silently create an authoritative mapping.

Unmapped lines remain visible but cannot reserve/deduct inventory.

## Why

Seller SKUs are editable and may be duplicated/replaced; provider IDs are more durable for established integrations. Human confirmation prevents silent inventory corruption.
