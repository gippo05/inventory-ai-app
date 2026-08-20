# Definition of Done - Frozen V1

A task is not complete merely because the UI works.

- [ ] Task contract and acceptance criteria pass.
- [ ] Owning module/dependencies are correct.
- [ ] Domain purity/architecture tests pass.
- [ ] Business invariants, authorization, tenant/location/provider scope are correct.
- [ ] Transaction and idempotency behavior is safe.
- [ ] Persistent changes have migrations and RLS/security tests as applicable.
- [ ] Audit/history semantics are correct.
- [ ] Lint, typecheck, relevant tests, architecture checks, and build pass.
- [ ] Independent QA has no blocking defect/architecture violation.
- [ ] Documentation impact reviewed.

Marketplace-specific when applicable:

- [ ] No marketplace write capability introduced.
- [ ] No plaintext secrets in DB/client/logs/AI.
- [ ] Provider authenticity, replay, duplicate, out-of-order behavior tested.
- [ ] Unmapped lines cannot mutate inventory.
- [ ] Provider status/financial mapping explicit and fixture-tested.
- [ ] Reconciliation/recovery behavior tested.
