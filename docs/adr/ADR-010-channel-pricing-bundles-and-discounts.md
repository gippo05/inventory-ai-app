# ADR-010 - Channel Pricing, Virtual Bundles, and Discounts

Status: **Accepted / Frozen**  
Date: **2026-08-20**

## Decision

Product/Bundle may own an internal default/physical-store price. Marketplace listed prices are provider-owned observed data and read-only in V1.

OrderItem snapshots actual listed/base price, seller/manual discount, provider/platform discount where supplied, and net line amount. Marketplace fees are stored as extensible provider/normalized fee lines; no fixed platform percentage is embedded in domain logic.

V1 packages are virtual Bundles composed of Product quantities. Bundle inventory is derived from components; bundles do not own independent physical stock.

## Why

Physical, wholesale, Shopee, Lazada, and TikTok Shop prices legitimately differ. Platform fee structures change. Virtual bundles match the merchant's packaging workflow without introducing unnecessary assembled-stock complexity.
