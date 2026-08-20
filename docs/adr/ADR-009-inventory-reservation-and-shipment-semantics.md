# ADR-009 - Inventory Reservation and Shipment Semantics

Status: **Accepted / Frozen**  
Date: **2026-08-20**

## Decision

Inventory distinguishes On Hand, Reserved, and Available.

Marketplace order accepted/imported -> reserve.  
Cancellation before shipment -> release reservation.  
Shipment -> consume reservation and decrement physical On Hand.  
Settlement -> financial state only.  
Return -> no stock addition until physical receipt plus explicit Sellable inspection.

## Why

On Hand must reflect physical reality while Available must prevent overselling items already committed to open marketplace orders.
