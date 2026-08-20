# Architecture Enforcement - Frozen V1

Architecture is correctness.

Automated import/lint rules enforce module public surfaces and domain purity. Architecture tests prohibit circular modules and AI mutation capabilities.

New V1 marketplace rules to enforce/test:

- Domain cannot import provider SDK/types.
- No `updateMarketplaceStock`, `updateMarketplacePrice`, listing mutation, or order-action capability may exist in V1 provider contracts.
- Marketplace credentials cannot be returned through public query DTOs.
- Marketplace webhook adapters cannot import Inventory repositories directly; they call public application capabilities.
- Unmapped external sellables cannot trigger inventory mutations.

Agents may not silently alter architecture. Significant changes require architecture-owner decision and ADR where appropriate.
