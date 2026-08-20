# Marketplace Integration Architecture - Frozen V1

Freeze date: 2026-08-20

Providers: Shopee, Lazada, TikTok Shop.

## Authority boundary

Provider -> Our App: allowed reads/events.  
Our App -> Provider operational mutations: prohibited in V1.

Our application may update its own Order, Reservation, Inventory, Return, Settlement, mapping, and derived read models after provider facts are verified and normalized.

## Mapping

Durable mapping key: MarketplaceConnection + provider-issued external sellable identity. Seller SKU may suggest initial match and is expected to be particularly useful where the business uses the same SKU internally and on marketplaces. Human confirmation establishes the mapping; provider IDs become the durable link.

## Lifecycle

Order imported -> reserve mapped internal inventory.  
Cancelled pre-shipment -> release reservation.  
Shipped -> consume reservation + decrement OnHand + Pending Settlement.  
Settled -> financial state only.  
Return observed -> track lifecycle only.  
Physically returned -> Owner/Manager decides Sellable vs Unsellable.  
Sellable -> restock; Unsellable -> no sellable stock increase.

## Security

Provider authorization occurs on provider-owned login/approval surfaces. Do not collect marketplace passwords. Token credentials are encrypted using external key management; never expose plaintext to browser/logs/AI.

## Reliability

Verify provider authenticity/signatures, persist integration receipts, enforce idempotency and monotonic lifecycle rules, and schedule reconciliation because webhook delivery cannot be assumed complete.

## Official documentation references

- Shopee: https://open.shopee.com/developer-guide/20 ; https://open.shopee.com/developer-guide/18
- Lazada: https://open.lazada.com/apps/doc/doc?docId=108260&nodeId=10777
- TikTok Shop: https://partner.tiktokshop.com/docv2/page/authorization-guide-202309 ; https://partner.tiktokshop.com/docv2/page/tts-webhooks-overview

Re-verify provider behavior immediately before implementation.
