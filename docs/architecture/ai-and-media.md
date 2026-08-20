# AI & Media - Frozen V1

AI remains explanation/prioritization only. Deterministic application/analytics logic owns inventory, settlement, pricing snapshots, fee aggregation, mapping status, forecasting, and restock calculations.

Cloudflare Workers AI remains initial provider behind `AiInsightProvider`; no RAG in V1.

AI has no arbitrary DB access and no marketplace credentials/raw sensitive provider payload access.

Product media remains Cloudflare R2 behind provider-neutral ObjectStorage, with separate ProductImage model and tenant-aware upload guardrails.
