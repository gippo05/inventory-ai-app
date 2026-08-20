# ADR-004 — Cloudflare R2 Product Media

Frozen baseline date: **2026-08-20**

Status: **Accepted**

## Decision

Use Cloudflare R2 as the V1 object store for product images.

Keep object storage behind an application/infrastructure abstraction.

Model ProductImage separately from Product so multiple images can be supported structurally.

## Reasons

- generous free allowance for V1;
- free egress is attractive for repeatedly loaded product images;
- already using Cloudflare infrastructure for Workers AI;
- easy future replacement if storage requirements change.

## Tradeoffs

- another provider to configure;
- the team/user must learn R2;
- upload/security behavior must be designed carefully.

## Learning Requirement

Implementation should include step-by-step R2 guidance rather than assuming prior experience.
