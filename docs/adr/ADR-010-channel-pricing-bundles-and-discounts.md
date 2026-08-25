# ADR-010 - Channel Pricing, Virtual Bundles, and Discounts

Status: **Accepted / Frozen; amended by DG-014, DG-016, DG-019, and DG-020**
Date: **2026-08-20**

Pricing-policy amendments: **2026-08-24 (DG-014); 2026-08-25 (DG-016, DG-019, DG-020)**

## Decision

Product/Bundle owns current internal physical selling-price definitions for **RETAIL** and **TECHNICIAN**. Retail is the normal/default physical-store customer price. Technician is independently configured for technicians/trade customers; it is not a fixed Retail formula or a generic manual discount. Acquisition/capital/unit cost is separate from selling-price tiers. Marketplace listed prices are provider-owned observed data and read-only in V1.

OrderItem snapshots the selected internal price tier where applicable, `baseUnitPrice`, fixed-PHP `manualDiscountPerUnit`, `finalUnitPrice`, `lineTotal`, provider/platform discount where supplied, and cost/COGS basis. For Physical Store, the selected tier is RETAIL or TECHNICIAN. For Wholesale, selectedPriceTier is null/not applicable and baseUnitPrice is explicitly negotiated per-unit PHP pricing. Marketplace fees are stored as extensible provider/normalized fee lines; no fixed platform percentage is embedded in domain logic.

Internal Commerce amounts use the V1 Business operating currency PHP under DG-013. This does not remove currency from `Money`: authoritative values remain currency-aware, represented in bigint minor units with exact arithmetic. Payment terms and actual payment rails are governed by DG-003 and remain separate from price tiers and discounts.

DG-016 and DG-019 freeze manual discounts as line-level, per-unit, fixed PHP monetary amounts only, with `0 <= manualDiscountPerUnit <= baseUnitPrice` and no negative final unit price. Percentage-based discounts, arbitrary Order-level discounts, and further approval, allocation, promotion, coupon, or automatic-discount policy are not part of this decision. A manual discount remains separate from Retail/Technician tier selection; Owner/Manager may apply it and Cashier may not.

DG-020 freezes Wholesale as a separate transaction-pricing workflow using negotiated per-unit PHP pricing. Wholesale does not automatically use Retail or Technician and does not add a persistent Wholesale Catalog tier. Negotiated price and line discount facts are historical OrderItem snapshots.

V1 packages are virtual Bundles composed of Product quantities. Bundle inventory is derived from components; bundles do not own independent physical stock.

## Why

Physical, wholesale, Shopee, Lazada, and TikTok Shop prices legitimately differ. Platform fee structures change. Virtual bundles match the merchant's packaging workflow without introducing unnecessary assembled-stock complexity.
