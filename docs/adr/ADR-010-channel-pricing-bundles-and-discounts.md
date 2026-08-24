# ADR-010 - Channel Pricing, Virtual Bundles, and Discounts

Status: **Accepted / Frozen; amended by DG-014**
Date: **2026-08-20**

Pricing-policy amendment: **2026-08-24**

## Decision

Product/Bundle owns current internal physical selling-price definitions for **RETAIL** and **TECHNICIAN**. Retail is the normal/default physical-store customer price. Technician is independently configured for technicians/trade customers; it is not a fixed Retail formula or a generic manual discount. Acquisition/capital/unit cost is separate from selling-price tiers. Marketplace listed prices are provider-owned observed data and read-only in V1.

OrderItem snapshots the selected internal price tier where applicable, configured/applied tier base price, seller/manual discount, provider/platform discount where supplied, and final unit/line amount. Marketplace fees are stored as extensible provider/normalized fee lines; no fixed platform percentage is embedded in domain logic.

V1 packages are virtual Bundles composed of Product quantities. Bundle inventory is derived from components; bundles do not own independent physical stock.

## Why

Physical, wholesale, Shopee, Lazada, and TikTok Shop prices legitimately differ. Platform fee structures change. Virtual bundles match the merchant's packaging workflow without introducing unnecessary assembled-stock complexity.
