import ael
import ael.ref as ref
import ael.impl as impl

ael.Component("sales_domain") {
    parent = ref.component("sales")
    title = "Sales domain"
    statement = "Pure order, payment derivation, return quantity/inspection, refund derivation, and historical bundle expansion rules."
    preserves = [
        ref.invariant("exact_php_money"),
        ref.invariant("return_historical_bundle_immutability"),
        ref.invariant("refund_capacity_and_parent_lock"),
    ]
    forbids = [
        ael.Forbid(ref.component("sales_application")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "Domain layer cannot depend on application use cases."
        },
        ael.Forbid(ref.component("sales_infrastructure")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "Domain layer cannot depend on infrastructure."
        },
        ael.Forbid(ref.component("sales_request_runtime")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "Domain layer cannot depend on request runtime composition."
        },
        ael.Forbid(ref.component("inventory_application")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "Domain layer cannot depend on another module's application layer."
        },
        ael.Forbid(ref.component("inventory_infrastructure")) {
            per = [ref.decision("adr_001_modular_monolith")]
            reason = "Domain layer cannot depend on another module's infrastructure."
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

ael.Component("sales_application") {
    parent = ref.component("sales")
    title = "Sales application"
    statement = "Physical POS checkout, wholesale order creation and lifecycle, payment collection, return workflow, refund approval, and operational read queries."
    preserves = [
        ref.invariant("exact_php_money"),
        ref.invariant("wholesale_fulfillment_lifecycle"),
        ref.invariant("return_historical_bundle_immutability"),
        ref.invariant("refund_capacity_and_parent_lock"),
        ref.invariant("idempotent_outbox_atomicity"),
        ref.invariant("tenant_and_capability_isolation"),
    ]
    forbids = [
        ael.Forbid(ref.component("sales_infrastructure")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "Application layer cannot depend on concrete infrastructure."
        },
        ael.Forbid(ref.component("sales_request_runtime")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "Application layer cannot depend on request runtime composition."
        },
        ael.Forbid(ref.component("inventory_infrastructure")) {
            per = [ref.decision("adr_001_modular_monolith")]
            reason = "No module may import another module's infrastructure or repositories."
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

ael.Component("sales_queries_and_ports") {
    parent = ref.component("sales_application")
    title = "Sales queries and application ports"
    statement = "Read-only order and return query services plus sales persistence port interfaces."
    forbids = [
        ael.Forbid(ref.component("shared_postgres_error")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "Sales queries and ports must stay free of PostgreSQL error helpers."
        },
    ]
}

ael.Component("sales_commands") {
    parent = ref.component("sales_application")
    title = "Sales application commands"
    statement = "Authoritative POS, wholesale, payment, return, and refund commands (Phase 2 target to remove deprecated shared_postgres_error imports)."
}

ael.Component("sales_infrastructure") {
    parent = ref.component("sales")
    title = "Sales persistence and query infrastructure"
    statement = "Drizzle sales and return repositories and read-model query repositories."
    forbids = [
        ael.Forbid(ref.component("organization_infrastructure")) {
            per = [ref.decision("adr_001_modular_monolith")]
            reason = "No module may import another module's infrastructure or repositories."
        },
        ael.Forbid(ref.component("catalog_infrastructure")) {
            per = [ref.decision("adr_001_modular_monolith")]
            reason = "No module may import another module's infrastructure or repositories."
        },
        ael.Forbid(ref.component("inventory_infrastructure")) {
            per = [ref.decision("adr_001_modular_monolith")]
            reason = "No module may import another module's infrastructure or repositories."
        },
        ael.Forbid(ref.component("app")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "Module infrastructure cannot depend on presentation."
        },
    ]
}

ael.Component("sales_request_runtime") {
    parent = ref.component("sales")
    title = "Sales request runtime (Phase 2 cross-module wiring target)"
    statement = "Temporary module-hosted request runtime file currently wiring Organization, Catalog, and Inventory infrastructure; isolated for Phase 2 extraction into server composition."
    forbids = [
        ael.Forbid(ref.component("app")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "Module runtime cannot depend on presentation."
        },
    ]
}

ael.Component("sales_entry") {
    parent = ref.component("sales")
    title = "Sales public barrel"
    statement = "Public TypeScript module entry re-exporting Sales capabilities."
}

ael.Operation(ref.component("sales_commands"), "fulfill_wholesale_order") {
    title = "Fulfill wholesale order"
    statement = "Transitions a RESERVED wholesale order to FULFILLED while consuming reserved stock and decreasing on_hand."
    preserves = [ref.invariant("wholesale_fulfillment_lifecycle")]
}

ael.Operation(ref.component("sales_commands"), "cancel_wholesale_order") {
    title = "Cancel wholesale order"
    statement = "Transitions a RESERVED wholesale order to CANCELLED and releases reservations without modifying on_hand."
    preserves = [ref.invariant("wholesale_fulfillment_lifecycle")]
}

ael.Operation(ref.component("sales_commands"), "receive_return") {
    title = "Receive return item"
    statement = "Transitions a ReturnItem from RECORDED to RECEIVED under parent order lock."
    preserves = [ref.invariant("return_historical_bundle_immutability")]
}

ael.Operation(ref.component("sales_commands"), "inspect_return") {
    title = "Inspect return item"
    statement = "Transitions a ReturnItem from RECEIVED to INSPECTED, validating non-negative sellable + unsellable = quantity and restocking sellable historical components (failing closed when historical composition is absent)."
    preserves = [ref.invariant("return_historical_bundle_immutability")]
}

ael.Operation(ref.component("sales_commands"), "approve_refund") {
    title = "Approve refund request"
    statement = "Transitions a PENDING refund request to APPROVED under parent order lock, creating an immutable Refund within paidAmount while leaving gross payment status and receivables unchanged."
    preserves = [ref.invariant("refund_capacity_and_parent_lock")]
}

ael.Operation(ref.component("sales_commands"), "reject_refund") {
    title = "Reject refund request"
    statement = "Transitions a PENDING refund request to REJECTED under parent order lock with no financial refund effect."
    preserves = [ref.invariant("refund_capacity_and_parent_lock")]
}

ael.State(ref.component("sales_domain"), "wholesale_order") {
    title = "Wholesale order fulfillment state"
    statement = "Authoritative wholesale fulfillment lifecycle orthogonal to gross payment status; AEL access=owner_only reflects module ownership."
    form = "store"
    persistence = "disk"
    access = "owner_only"
    concurrency = "mvcc"
    phases = ["RESERVED", "FULFILLED", "CANCELLED"]
    transitions = [
        ael.Transition {
            from = "RESERVED"
            to = "FULFILLED"
            via = [ref.component("sales_commands").operation("fulfill_wholesale_order")]
            condition = "All wholesale reservations consumed atomically."
        },
        ael.Transition {
            from = "RESERVED"
            to = "CANCELLED"
            via = [ref.component("sales_commands").operation("cancel_wholesale_order")]
            condition = "Order has not yet been fulfilled."
        },
    ]
    preserves = [ref.invariant("wholesale_fulfillment_lifecycle")]
}

ael.State(ref.component("sales_domain"), "return_item") {
    title = "ReturnItem inspection state"
    statement = "Per-order-item return progression ending in full-receipt, non-negative sellable/unsellable inspection with immutable historical bundle resolution; AEL access=owner_only reflects module ownership."
    form = "store"
    persistence = "disk"
    access = "owner_only"
    concurrency = "mvcc"
    phases = ["RECORDED", "RECEIVED", "INSPECTED"]
    transitions = [
        ael.Transition {
            from = "RECORDED"
            to = "RECEIVED"
            via = [ref.component("sales_commands").operation("receive_return")]
        },
        ael.Transition {
            from = "RECEIVED"
            to = "INSPECTED"
            via = [ref.component("sales_commands").operation("inspect_return")]
            condition = "sellableQuantity >= 0, unsellableQuantity >= 0, sellableQuantity + unsellableQuantity == quantity, and historical bundle components resolve."
        },
    ]
    preserves = [ref.invariant("return_historical_bundle_immutability")]
}

ael.State(ref.component("sales_domain"), "refund_request") {
    title = "RefundRequest approval state"
    statement = "Refund authorization workflow decoupled from ReturnItem inspection; approved refunds reduce net paid without altering gross payment status or receivables; AEL access=owner_only reflects module ownership."
    form = "store"
    persistence = "disk"
    access = "owner_only"
    concurrency = "mvcc"
    phases = ["PENDING", "APPROVED", "REJECTED"]
    transitions = [
        ael.Transition {
            from = "PENDING"
            to = "APPROVED"
            via = [ref.component("sales_commands").operation("approve_refund")]
            condition = "Cumulative approved refunds remain <= paidAmount."
        },
        ael.Transition {
            from = "PENDING"
            to = "REJECTED"
            via = [ref.component("sales_commands").operation("reject_refund")]
        },
    ]
    preserves = [ref.invariant("refund_capacity_and_parent_lock")]
}

impl.Bind(ref.component("sales_domain")) {
    owns = [impl.glob("src/modules/sales/domain/**")]
    code = [
        impl.symbol("derivePaymentState"),
        impl.symbol("deriveRefundState"),
        impl.symbol("expandHistoricalBundleComponents"),
    ]
    verified_by = [
        impl.file("tests/unit/sales-domain.test.ts"),
        impl.file("tests/unit/returns-domain.test.ts"),
    ]
}

impl.Bind(ref.component("sales_queries_and_ports")) {
    owns = [
        impl.glob("src/modules/sales/application/queries/**"),
        impl.glob("src/modules/sales/application/ports/**"),
    ]
}

impl.Bind(ref.component("sales_commands")) {
    owns = [impl.glob("src/modules/sales/application/commands/**")]
    verified_by = [
        impl.file("tests/unit/complete-physical-sale.test.ts"),
        impl.file("tests/unit/wholesale-workflow.test.ts"),
        impl.file("tests/integration/returns-refunds.integration.test.ts"),
    ]
}

impl.Bind(ref.component("sales_infrastructure")) {
    owns = [
        impl.glob("src/modules/sales/infrastructure/drizzle-return-query-repository.ts"),
        impl.glob("src/modules/sales/infrastructure/drizzle-return-repository.ts"),
        impl.glob("src/modules/sales/infrastructure/drizzle-sales-query-repository.ts"),
        impl.glob("src/modules/sales/infrastructure/drizzle-sales-repository.ts"),
    ]
    verified_by = [
        impl.file("tests/integration/complete-physical-sale.integration.test.ts"),
        impl.file("tests/integration/wholesale-workflow.integration.test.ts"),
        impl.file("tests/integration/return-security.integration.test.ts"),
    ]
}

impl.Bind(ref.component("sales_request_runtime")) {
    owns = [impl.glob("src/modules/sales/infrastructure/sales-request-runtime.ts")]
}

impl.Bind(ref.component("sales_entry")) {
    owns = [impl.glob("src/modules/sales/index.ts")]
}
