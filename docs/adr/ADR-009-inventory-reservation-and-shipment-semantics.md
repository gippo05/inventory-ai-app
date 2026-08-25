# ADR-009 - Inventory Reservation and Shipment Semantics

Status: **Accepted / Frozen; amended by DG-017 and DG-020**
Date: **2026-08-20**

Amendment: **2026-08-25 — DG-017 Physical Sale Fulfillment Movement**
Amendment: **2026-08-25 — DG-020 Wholesale Minimal Fulfillment Lifecycle**

## Decision

Inventory distinguishes On Hand, Reserved, and Available.

Marketplace order accepted/imported -> reserve.  
Cancellation before shipment -> release reservation.  
Shipment -> consume reservation and decrement physical On Hand.  
Immediate Physical Store handoff -> record `SALE_FULFILLMENT` and decrement physical On Hand.
Shipment-based fulfillment -> record `SALE_SHIPMENT` and decrement physical On Hand.
Wholesale fulfillment from a previously created reservation -> use `RESERVED` -> `FULFILLED` or `CANCELLED`; `FULFILLED` consumes the reservation, decrements physical On Hand, and records `SALE_SHIPMENT`; `CANCELLED` releases only an unfulfilled reservation and records no physical stock-out movement.
Settlement -> financial state only.  
Return -> no stock addition until physical receipt plus explicit Sellable inspection.

## Why

On Hand must reflect physical reality while Available must prevent overselling items already committed to open orders. DG-017 adds a distinct immediate-sale vocabulary and DG-020 makes the minimal Wholesale reservation/fulfillment lifecycle explicit without changing the reservation boundary or Sprint 2 invariants. Payment state remains separate from physical fulfillment state.
