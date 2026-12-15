# AGENTS.md

## Authority

- Gian is the architecture owner and final decision-maker.
- Investigate before proposing changes.
- Present implementation options, tradeoffs, risks, and edge cases.
- Obtain explicit approval before implementation.
- Do not expand the approved scope without authorization.
- Challenge questionable decisions with evidence.

## Engineering workflow

- Use Pi with Qwen4 as the primary implementation agent.
- Invoke Pstack Poteto mode for nontrivial engineering tasks.
- Use a lightweight workflow for trivial changes.
- Prefer existing tools and simple solutions over custom abstractions.
- Obtain approval before adding dependencies or changing architecture.

## Source of truth

Follow the approved specifications:

- `MASTER-V1-ENGINEERING-SPEC-FROZEN.md`
- `MASTER-V1-DELIVERY-PLAN-FROZEN.md`
- `docs/frontend/FRONTEND-UI-SPEC-FROZEN.md`
- `FREEZE-MANIFEST.md`
- Active sprint specifications and accepted architectural decisions.

Report conflicts between specifications and implementation. Do not resolve architectural conflicts independently.

## Architecture

- Preserve module boundaries and domain ownership.
- Protect tenant isolation and authorization.
- Preserve financial and inventory invariants.
- Use exact arithmetic for monetary values.
- Maintain transaction atomicity and idempotency.
- Keep business logic outside presentation and infrastructure layers.
- Do not modify frozen behavior without approval.

## Code quality

- Loki enforcement is mandatory.
- Zero tolerance for existing and new violations at acceptance.
- Do not bypass, disable, or weaken guardrails.
- Do not weaken tests to obtain passing results.
- Report violations outside the approved scope and obtain authorization before remediation.
- Prefer clear, minimal, maintainable code.

## Verification

- Run all applicable deterministic checks.
- Require independent QA for architecture, security, financial logic, inventory integrity, concurrency, and database changes.
- GPT-6.2 SOL is the preferred independent reviewer.
- Report failures, skipped checks, limitations, and unresolved findings.
- Never claim completion without verification evidence.

## Git governance

- Local commits are permitted after approved implementation and successful validation.
- Pushes, merges, deployments, and releases require explicit approval.
- Never commit credentials, secrets, or unnecessary generated artifacts.
- Preserve accepted sprint baselines and existing Git history.

## Context discipline

- Load only relevant specifications, skills, and source files.
- For unfamiliar code paths, use the native Graphify MCP query tool with a small token budget (start at 800), then verify relevant source and frozen requirements. Graph relationships are navigation hints, not proof of behavior.
- Use the configured local code-only graph; do not override its project path or send project content to external Graphify backends. The orchestrator refreshes the graph after approved code-change batches. If the graph is unavailable, stale, or unnecessary for a known file, inspect source directly. Do not require a graph query for every task.
- Do not duplicate Pstack instructions.
- Do not introduce mandatory context manifests or redundant orchestration layers.

## Definition of done

An implementation is eligible for acceptance only when:

- Approved requirements are satisfied.
- Applicable deterministic checks pass.
- No unresolved code-quality violations remain.
- Required independent QA passes.
- Evidence and remaining risks are presented to the architecture owner.

Final acceptance belongs to Gian.