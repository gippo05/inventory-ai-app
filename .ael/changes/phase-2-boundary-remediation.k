import ael.change as change
import ael.ref as ref

change.Change("phase-2-boundary-remediation") {
    base = "HEAD"
    title = "Phase 2 incremental architectural boundary remediation"
    statement = "Deprecates the four isolated Phase 2 debt components (shared_postgres_error and the three module-hosted *_request_runtime files) while keeping zero arch/forbidden-dep waivers active."
    rationale = "Component-scoped arch/forbidden-dep waivers would suppress new forbidden edges inside the same component. Isolating the four exact Phase 2 debt components lets strict AEL block every new violation immediately (including inside inventory_commands, sales_commands, and all Drizzle repositories) while tracking the exact components Phase 2 will retire."
    motivated_by = [
        ref.decision("adr_001_modular_monolith"),
        ref.decision("adr_003_inward_module_layers"),
    ]
    deprecates = [
        ref.component("shared_postgres_error"),
        ref.component("catalog_request_runtime"),
        ref.component("inventory_request_runtime"),
        ref.component("sales_request_runtime"),
    ]
}
