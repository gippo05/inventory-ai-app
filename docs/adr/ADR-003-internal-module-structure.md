# ADR-003 — Internal Module Structure

Frozen baseline date: **2026-08-20**

Status: **Accepted**

## Decision

Organize the application by business capability.

Each major module contains:

```text
domain/
application/
  commands/
  queries/
infrastructure/
index.ts
```

`src/app` is presentation/application-entry only.

`src/shared` is limited to genuinely cross-cutting primitives.

## Dependency Direction

External world → Application → Domain.

Infrastructure implements persistence/provider details but does not define domain behavior.

## Enforcement

Module boundaries and domain purity are mechanically enforced by lint/import rules and a small architecture-test suite.
