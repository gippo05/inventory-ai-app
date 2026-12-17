import ael
import ael.ref as ref
import ael.impl as impl

ael.Component("inventory_domain") {
    parent = ref.component("inventory")
    title = "Inventory domain"
    statement = "Pure InventoryPosition aggregate enforcing stock conservation, reservation bounds, and signed 64-bit limits."
    preserves = [ref.invariant("stock_conservation")]
    forbids = [
        ael.Forbid(ref.component("inventory_application")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "Domain layer cannot depend on application use cases."
        },
        ael.Forbid(ref.component("inventory_infrastructure")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "Domain layer cannot depend on infrastructure."
        },
        ael.Forbid(ref.component("inventory_request_runtime")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "Domain layer cannot depend on request runtime composition."
        },
        ael.Forbid(ref.component("catalog_application")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "Domain layer cannot depend on another module's application layer."
        },
        ael.Forbid(ref.component("catalog_infrastructure")) {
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

ael.Component("inventory_application") {
    parent = ref.component("inventory")
    title = "Inventory application"
    statement = "Stock receipt, adjustment, single and bundle reservations, physical fulfillment, wholesale reservations, returned-item restocking, and operational queries."
    preserves = [
        ref.invariant("stock_conservation"),
        ref.invariant("idempotent_outbox_atomicity"),
        ref.invariant("tenant_and_capability_isolation"),
    ]
    forbids = [
        ael.Forbid(ref.component("inventory_infrastructure")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "Application layer cannot depend on concrete infrastructure."
        },
        ael.Forbid(ref.component("inventory_request_runtime")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "Application layer cannot depend on request runtime composition."
        },
        ael.Forbid(ref.component("catalog_infrastructure")) {
            per = [ref.decision("adr_001_modular_monolith")]
            reason = "No module may import another module's infrastructure or repositories."
        },
        ael.Forbid(ref.component("organization_infrastructure")) {
            per = [ref.decision("adr_001_modular_monolith")]
            reason = "No module may import another module's infrastructure or repositories."
        },
        ael.Forbid(ref.component("shared_database")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "Application layer cannot depend on shared database connection or transaction manager."
        },
        ael.Forbid(ref.component("app")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "Application layer cannot depend on presentation."
        },
    ]
}

ael.Component("inventory_queries") {
    parent = ref.component("inventory_application")
    title = "Inventory application queries"
    statement = "Read-only operational inventory projections."
    forbids = [
        ael.Forbid(ref.component("shared_postgres_error")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "Inventory queries must stay free of PostgreSQL error helpers."
        },
    ]
}

ael.Component("inventory_commands") {
    parent = ref.component("inventory_application")
    title = "Inventory application commands"
    statement = "Authoritative inventory write commands (Phase 2 target to remove deprecated shared_postgres_error imports)."
}

ael.Component("inventory_infrastructure") {
    parent = ref.component("inventory")
    title = "Inventory persistence infrastructure"
    statement = "Drizzle inventory repository and schema definitions."
    forbids = [
        ael.Forbid(ref.component("organization_infrastructure")) {
            per = [ref.decision("adr_001_modular_monolith")]
            reason = "No module may import another module's infrastructure or repositories."
        },
        ael.Forbid(ref.component("catalog_infrastructure")) {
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

ael.Component("inventory_request_runtime") {
    parent = ref.component("inventory")
    title = "Inventory request runtime (Phase 2 cross-module wiring target)"
    statement = "Temporary module-hosted request runtime file currently wiring Organization and Catalog infrastructure; isolated for Phase 2 extraction into server composition."
    forbids = [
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

ael.Component("inventory_entry") {
    parent = ref.component("inventory")
    title = "Inventory public barrel"
    statement = "Public TypeScript module entry re-exporting Inventory capabilities."
}

ael.State(ref.component("inventory_domain"), "inventory_position") {
    title = "InventoryPosition aggregate"
    statement = "Per-business, per-location, per-product on_hand and reserved quantities with derived available = on_hand - reserved; AEL access=owner_only reflects module ownership."
    form = "store"
    persistence = "disk"
    access = "owner_only"
    concurrency = "mvcc"
    preserves = [ref.invariant("stock_conservation")]
}

impl.Bind(ref.component("inventory_domain")) {
    owns = [impl.glob("src/modules/inventory/domain/**")]
    code = [impl.symbol("InventoryPosition")]
    verified_by = [impl.file("tests/unit/inventory-position.test.ts")]
}

impl.Bind(ref.component("inventory_queries")) {
    owns = [impl.glob("src/modules/inventory/application/queries/**")]
}

impl.Bind(ref.component("inventory_commands")) {
    owns = [impl.glob("src/modules/inventory/application/commands/**")]
    verified_by = [
        impl.file("tests/unit/receive-stock.test.ts"),
        impl.file("tests/unit/restock-returned.test.ts"),
        impl.file("tests/integration/inventory-concurrency.integration.test.ts"),
    ]
}

impl.Bind(ref.component("inventory_infrastructure")) {
    owns = [
        impl.glob("src/modules/inventory/infrastructure/drizzle-inventory-repository.ts"),
        impl.glob("src/modules/inventory/infrastructure/schema.ts"),
    ]
    verified_by = [
        impl.file("tests/integration/receive-stock.integration.test.ts"),
        impl.file("tests/integration/sprint-3-fulfill-available.integration.test.ts"),
    ]
}

impl.Bind(ref.component("inventory_request_runtime")) {
    owns = [impl.glob("src/modules/inventory/infrastructure/inventory-request-runtime.ts")]
}

impl.Bind(ref.component("inventory_entry")) {
    owns = [impl.glob("src/modules/inventory/index.ts")]
}
