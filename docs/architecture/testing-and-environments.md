# Testing & Environments - Frozen V1

Local -> Staging -> Production. Local Supabase/Docker/Postgres/Auth/Edge Functions/migrations/seeds remain standard.

Risk-based testing priority now includes reservations, bundle expansion, marketplace idempotency/replay/out-of-order events, mapping identity, credential security, tenant isolation, and return inspection.

Normal CI must not depend on live marketplace or AI providers. Use deterministic provider fixtures/fakes; run separate sandbox/live integration suites behind explicit gates.

Real PostgreSQL integration tests are mandatory for transaction rollback, concurrent reservation/shipment, duplicate effects, RLS, outbox atomicity, migration behavior, and mapping uniqueness.

Production marketplace credentials never exist in local development.
