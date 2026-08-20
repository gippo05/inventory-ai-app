# ADR-007 - Marketplace Credential Protection

Status: **Accepted / Frozen**  
Date: **2026-08-20**

## Decision

Marketplace access/refresh tokens and equivalent credentials are high-value production secrets. Store them only as application-encrypted ciphertext using authenticated encryption with key material separated from PostgreSQL through an external KMS/key-management boundary.

Plaintext credentials may exist only transiently inside authorized server workloads. They must never reach browser/client bundles, logs, analytics, AI prompts, general API responses, or source control.

Provider app secrets/partner keys are server-only. Production/staging/dev credentials are isolated. Use minimum scopes and provider-supported webhook/network protections.

## Why

The connected shops may be high-value businesses. Database encryption-at-rest alone does not sufficiently reduce the impact of a database dump or application-data exposure.

## Consequences

Concrete KMS vendor/runtime identity is an implementation gate. Real production shops cannot be connected until the Marketplace Production Security Gate passes.
