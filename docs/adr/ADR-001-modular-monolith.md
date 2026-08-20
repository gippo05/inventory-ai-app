# ADR-001 — Modular Monolith

Frozen baseline date: **2026-08-20**

Status: **Accepted**

## Context

The application requires strong transactional consistency between Sales, Inventory, Payments, and Refunds while being developed initially by a small team.

## Decision

Use one deployable application organized into strongly bounded business modules.

Derived analytics and AI-related workloads may be handled asynchronously.

## Reasons

- simple transaction boundaries;
- lower deployment complexity;
- easier debugging;
- easier local development;
- explicit domain ownership;
- future extraction remains possible.

## Rejected

- unstructured layered monolith;
- microservices for V1.

## Tradeoffs

- modules share runtime resources;
- independent scaling is limited initially;
- architectural discipline is required to prevent boundary erosion.
