import ael
import ael.ref as ref
import ael.impl as impl

ael.Component("catalog_domain") {
    parent = ref.component("catalog")
    title = "Catalog domain"
    statement = "Pure virtual bundle availability calculation and branded Catalog identifiers."
    forbids = [
        ael.Forbid(ref.component("catalog_application")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "Domain layer cannot depend on application use cases."
        },
        ael.Forbid(ref.component("catalog_infrastructure")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "Domain layer cannot depend on infrastructure."
        },
        ael.Forbid(ref.component("catalog_request_runtime")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "Domain layer cannot depend on request runtime composition."
        },
        ael.Forbid(ref.component("organization_application")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "Domain layer cannot depend on another module's application layer."
        },
        ael.Forbid(ref.component("organization_infrastructure")) {
            per = [ref.decision("adr_001_modular_monolith")]
            reason = "Domain layer cannot depend on another module's infrastructure."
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

ael.Component("catalog_application") {
    parent = ref.component("catalog")
    title = "Catalog application"
    statement = "Catalog commands, queries, pricing updates, commerce read capability, and non-transactional image upload orchestration."
    preserves = [ref.invariant("tenant_and_capability_isolation")]
    forbids = [
        ael.Forbid(ref.component("catalog_infrastructure")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "Application layer cannot depend on concrete infrastructure."
        },
        ael.Forbid(ref.component("catalog_request_runtime")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "Application layer cannot depend on request runtime composition."
        },
        ael.Forbid(ref.component("organization_infrastructure")) {
            per = [ref.decision("adr_001_modular_monolith")]
            reason = "No module may import another module's infrastructure or repositories."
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

ael.Component("catalog_infrastructure") {
    parent = ref.component("catalog")
    title = "Catalog persistence and media infrastructure"
    statement = "Drizzle catalog and image repositories, Sharp image normalization, and Cloudflare R2 storage."
    forbids = [
        ael.Forbid(ref.component("organization_infrastructure")) {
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

ael.Component("catalog_request_runtime") {
    parent = ref.component("catalog")
    title = "Catalog request runtime (Phase 2 cross-module wiring target)"
    statement = "Temporary module-hosted request runtime file currently wiring Organization infrastructure; isolated for Phase 2 extraction into server composition."
    forbids = [
        ael.Forbid(ref.component("inventory_infrastructure")) {
            per = [ref.decision("adr_001_modular_monolith")]
            reason = "Cannot import inventory infrastructure."
        },
        ael.Forbid(ref.component("sales_infrastructure")) {
            per = [ref.decision("adr_001_modular_monolith")]
            reason = "Cannot import sales infrastructure."
        },
        ael.Forbid(ref.component("app")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "Module runtime cannot depend on presentation."
        },
    ]
}

ael.Component("catalog_entry") {
    parent = ref.component("catalog")
    title = "Catalog public barrel"
    statement = "Public TypeScript module entry re-exporting Catalog capabilities."
}

impl.Bind(ref.component("catalog_domain")) {
    owns = [impl.glob("src/modules/catalog/domain/**")]
    code = [impl.symbol("calculateBundleAvailability")]
    verified_by = [impl.file("tests/unit/bundle-availability.test.ts")]
}

impl.Bind(ref.component("catalog_application")) {
    owns = [impl.glob("src/modules/catalog/application/**")]
    verified_by = [
        impl.file("tests/unit/catalog-operations.test.ts"),
        impl.file("tests/unit/upload-product-image.test.ts"),
    ]
}

impl.Bind(ref.component("catalog_infrastructure")) {
    owns = [
        impl.glob("src/modules/catalog/infrastructure/crypto-product-image-id-generator.ts"),
        impl.glob("src/modules/catalog/infrastructure/drizzle-catalog-repository.ts"),
        impl.glob("src/modules/catalog/infrastructure/drizzle-product-image-repository.ts"),
        impl.glob("src/modules/catalog/infrastructure/schema.ts"),
        impl.glob("src/modules/catalog/infrastructure/media/**"),
        impl.glob("src/modules/catalog/infrastructure/object-storage/**"),
    ]
    verified_by = [
        impl.file("tests/integration/catalog-persistence.integration.test.ts"),
        impl.file("tests/integration/catalog-upload.integration.test.ts"),
    ]
}

impl.Bind(ref.component("catalog_request_runtime")) {
    owns = [impl.glob("src/modules/catalog/infrastructure/catalog-request-runtime.ts")]
}

impl.Bind(ref.component("catalog_entry")) {
    owns = [impl.glob("src/modules/catalog/index.ts")]
}
