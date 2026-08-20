# ADR-005 — No Vector RAG in V1

Frozen baseline date: **2026-08-20**

Status: **Accepted**

## Context

The core AI use cases are questions about structured sales, inventory, refunds, forecasts, and restock recommendations.

## Decision

Do not introduce vector RAG in V1.

Use authoritative application queries/tools to retrieve structured business facts for AI explanations.

## Reasons

- relational data already answers the relevant questions;
- deterministic calculations are safer than semantic retrieval for inventory facts;
- avoids unnecessary embeddings/vector-store/document-ingestion complexity;
- reduces infrastructure and evaluation burden.

## Future Trigger

Reconsider RAG only when a demonstrated requirement appears for unstructured knowledge such as supplier documents, business policies, manuals, contracts, or notes.
