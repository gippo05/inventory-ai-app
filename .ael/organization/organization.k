import ael
import ael.ref as ref
import ael.impl as impl
import packs.security as security

ael.Component("organization_domain") {
    parent = ref.component("organization")
    title = "Organization domain"
    statement = "Centralized OWNER, MANAGER, and CASHIER capability matrix and membership role rules."
    preserves = [ref.invariant("tenant_and_capability_isolation")]
    forbids = [
        ael.Forbid(ref.component("organization_application")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "Domain layer cannot depend on application use cases."
        },
        ael.Forbid(ref.component("organization_infrastructure")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "Domain layer cannot depend on infrastructure."
        },
        ael.Forbid(ref.component("shared_database")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "Domain layer cannot depend on database infrastructure."
        },
        ael.Forbid(ref.component("shared_postgres_error")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "Domain layer cannot depend on PostgreSQL helpers."
        },
        ael.Forbid(ref.component("app")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "Domain layer cannot depend on presentation."
        },
    ]
}

ael.Component("organization_application") {
    parent = ref.component("organization")
    title = "Organization application"
    statement = "Business bootstrap, membership management, and trusted execution-context resolution."
    preserves = [ref.invariant("tenant_and_capability_isolation")]
    forbids = [
        ael.Forbid(ref.component("organization_infrastructure")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "Application layer cannot depend on concrete infrastructure."
        },
        ael.Forbid(ref.component("shared_database")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "Application layer cannot depend on shared database infrastructure."
        },
        ael.Forbid(ref.component("shared_postgres_error")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "Application layer cannot depend on PostgreSQL helpers."
        },
        ael.Forbid(ref.component("app")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "Application layer cannot depend on presentation."
        },
    ]
}

ael.Component("organization_infrastructure") {
    parent = ref.component("organization")
    title = "Organization infrastructure"
    statement = "Drizzle organization repositories and request-bound Supabase actor authentication provider."
    forbids = [
        ael.Forbid(ref.component("catalog_infrastructure")) {
            per = [ref.decision("adr_001_modular_monolith")]
            reason = "No module may import another module's infrastructure or repositories."
        },
        ael.Forbid(ref.component("inventory_infrastructure")) {
            per = [ref.decision("adr_001_modular_monolith")]
            reason = "No module may import another module's infrastructure or repositories."
        },
        ael.Forbid(ref.component("sales_infrastructure")) {
            per = [ref.decision("adr_001_modular_monolith")]
            reason = "No module may import another module's infrastructure or repositories."
        },
        ael.Forbid(ref.component("app")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "Module infrastructure cannot depend on presentation."
        },
    ]
}

ael.Component("organization_entry") {
    parent = ref.component("organization")
    title = "Organization public barrel"
    statement = "Public TypeScript module entry re-exporting Organization capabilities."
}

ael.Operation(ref.component("organization_application"), "resolve_execution_context") {
    title = "Resolve execution context"
    statement = "Resolves verified Supabase actor identity and active business membership inside a caller-owned transaction."
    preserves = [ref.invariant("tenant_and_capability_isolation")]
}

security.Bind(ref.component("organization_application")) {
    privilege = "privileged"
}

security.Bind(ref.component("organization_application").operation("resolve_execution_context")) {
    sanitizes = [ref.invariant("tenant_and_capability_isolation")]
}

impl.Bind(ref.component("organization_domain")) {
    owns = [impl.glob("src/modules/organization/domain/**")]
    code = [impl.symbol("hasCapability"), impl.symbol("requireCapability"), impl.symbol("canManageMembershipRole")]
    verified_by = [impl.file("tests/unit/organization-authorization.test.ts")]
}

impl.Bind(ref.component("organization_application")) {
    owns = [impl.glob("src/modules/organization/application/**")]
    verified_by = [
        impl.file("tests/unit/organization-bootstrap.test.ts"),
        impl.file("tests/unit/organization-membership-management.test.ts"),
    ]
}

impl.Bind(ref.component("organization_infrastructure")) {
    owns = [impl.glob("src/modules/organization/infrastructure/**")]
    verified_by = [
        impl.file("tests/integration/organization-bootstrap.integration.test.ts"),
        impl.file("tests/integration/organization-rls.integration.test.ts"),
    ]
}

impl.Bind(ref.component("organization_entry")) {
    owns = [impl.glob("src/modules/organization/index.ts")]
}
