# ADR-006 - Marketplace Read/Event Integration Boundary

Status: **Accepted / Frozen**  
Date: **2026-08-20**

## Decision

Shopee, Lazada, and TikTok Shop integrations are read/event-only toward the external marketplace in V1. Provider events/reads may cause idempotent mutations to our own internal records through application use cases. V1 contains no marketplace writeback for stock, price, listings, promotions, cancellations, or other operational actions.

## Why

This solves the merchant's pain (automatic order/return/settlement observation and internal inventory reconciliation) while materially limiting the blast radius of a compromised integration and avoiding premature bidirectional synchronization complexity.

## Consequences

Provider contracts must not expose marketplace mutation methods. A future writeback feature requires a new architecture decision/security review.
