# Implementation Architecture - Frozen V1

```text
src/
  app/                       # presentation + Route Handler/Server Action adapters
  modules/
    organization/
    catalog/
    inventory/
    sales/
      infrastructure/
        marketplace/
          shopee/
          lazada/
          tiktok-shop/
    intelligence/
    ai-insights/
  shared/
supabase/
  migrations/
  functions/
docs/
```

Each business module: `domain/`, `application/commands`, `application/queries`, `infrastructure/`, `index.ts` public surface.

Domain forbids Next.js, React, Drizzle, Supabase SDK, Cloudflare SDK, provider SDKs, HTTP types, persistence implementations.

Route Handlers own marketplace callbacks/webhooks as thin adapters. They verify/parse, resolve MarketplaceConnection, call application use cases, and map results. They never own inventory/sales business rules.

Drizzle remains Infrastructure-only; top-level Tier-1 use cases own transactions through a small TransactionManager abstraction.
