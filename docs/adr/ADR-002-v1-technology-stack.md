# ADR-002 — V1 Technology Stack (Option B+)

Frozen baseline date: **2026-08-20**

Status: **Accepted**

## Decision

Use:
- Next.js + TypeScript;
- modular-monolith structure inside Next.js;
- Supabase PostgreSQL + Auth;
- Drizzle ORM + targeted raw SQL;
- Supabase Edge Functions + Cron for V1 async processing;
- transactional outbox;
- PostgreSQL read models;
- deterministic TypeScript intelligence/forecasting;
- Cloudflare Workers AI initially;
- Cloudflare R2 for product images.

Do not use initially:
- separate NestJS backend;
- Redis;
- queue broker;
- cache layer;
- microservices;
- Python ML service.

## Rationale

Optimize for:
- zero/very-low V1 infrastructure cost;
- simple deployment;
- one main language;
- clean architecture;
- future ability to extract a backend runtime without rewriting domain logic.

## Future

NestJS or another explicit backend runtime may be introduced later when backend/API separation, client diversity, or measurable scale justifies it.
