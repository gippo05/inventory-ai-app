# Agentic Development Protocol - Frozen 2026-08-20

The human user is the architecture owner. Agents execute the frozen architecture, identify conflicts, propose options, and may not silently change architecture.

Core roles remain Orchestrator, Implementor, independent QA/Tester, and Documentator. Spawn Security Reviewer for marketplace credentials/RLS and Database Reviewer for reservation/concurrency flows when risk justifies it.

Marketplace work must give workers only the provider-specific contract/fixtures needed for the task. Never place real production marketplace tokens in agent prompts, test fixtures, logs, or source files.

If architecture deviation is needed:

```text
ARCHITECTURE DECISION REQUIRED
Current architecture:
Issue:
Options:
Recommendation:
Impact:
```

Every implementation task uses the frozen Task Contract Template and passes the project Definition of Done.
