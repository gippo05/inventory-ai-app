import ael
import ael.ref as ref
import ael.impl as impl

ael.Constraint("v1_php_only_money") {
    category = "policy"
    title = "V1 PHP operating currency"
    statement = "Internal authoritative commerce amounts use exact bigint PHP minor units with no floating-point money, implicit rounding, or FX conversion."
    scope = [ref.component("shared"), ref.component("catalog"), ref.component("sales")]
}

ael.Constraint("v1_read_only_marketplaces") {
    category = "security"
    title = "V1 read-only marketplace boundary"
    statement = "Marketplace integrations are read and event only in V1 and never write stock, prices, listings, or orders back to external providers."
    scope = [ref.component("sales"), ref.component("inventory"), ref.component("ai_insights")]
}

ael.Invariant("stock_conservation") {
    category = "safety"
    title = "Stock conservation and non-negativity"
    statement = "Inventory positions satisfy 0 <= reserved <= on_hand, available = on_hand - reserved >= 0 within signed 64-bit bounds, and every on_hand transition pairs with one or more matching same-transaction stock movements."
    scope = [ref.component("inventory")]
}

ael.Invariant("exact_php_money") {
    category = "safety"
    title = "Exact PHP monetary arithmetic and payment bounds"
    statement = "Authoritative monetary values remain exact PHP bigint minor units, physical store sales require PAY_NOW with positive total and zero outstanding balance, and cumulative valid payments never exceed order total."
    scope = [ref.component("shared"), ref.component("sales")]
}

ael.Invariant("wholesale_fulfillment_lifecycle") {
    category = "safety"
    title = "Wholesale fulfillment lifecycle"
    statement = "Wholesale orders transition only from RESERVED to FULFILLED or CANCELLED; cancellation releases unfulfilled reservations without changing on_hand and blocks further payment collection."
    scope = [ref.component("sales"), ref.component("inventory")]
}

ael.Invariant("return_historical_bundle_immutability") {
    category = "safety"
    title = "Return capacity and historical bundle immutability"
    statement = "Returns require fulfilled orders, never exceed sold quantity, transition strictly RECORDED -> RECEIVED -> INSPECTED with non-negative sellable + unsellable = quantity, fail closed when historical bundle composition is absent, and restock sellable bundles using immutable historical components."
    scope = [ref.component("sales"), ref.component("inventory")]
}

ael.Invariant("refund_capacity_and_parent_lock") {
    category = "safety"
    title = "Refund capacity and parent-first locking"
    statement = "Refund requests transition strictly PENDING -> APPROVED or REJECTED, cumulative approved refunds never exceed paidAmount, refunds leave gross payment status and receivables unchanged per DG-021, and payment collection and refund approval serialize on the parent order row lock."
    scope = [ref.component("sales")]
}

ael.Invariant("tenant_and_capability_isolation") {
    category = "security"
    title = "Tenant isolation and role capability enforcement"
    statement = "Every authoritative mutation resolves actor identity from verified authentication, checks centralized OWNER/MANAGER/CASHIER capabilities server-side, redacts restricted fields from Cashier data projections, and enforces tenant RLS."
    scope = [ref.component("organization"), ref.component("catalog"), ref.component("inventory"), ref.component("sales"), ref.component("app")]
}

ael.Invariant("idempotent_outbox_atomicity") {
    category = "consistency"
    title = "Idempotent command replay and outbox atomicity"
    statement = "Duplicate business idempotency keys with matching fingerprints replay stored outcomes once, divergent fingerprints fail safely, and authoritative state mutations commit atomically with outbox records."
    scope = [ref.component("inventory"), ref.component("sales")]
}

ael.Invariant("no_marketplace_writeback") {
    category = "security"
    title = "No marketplace writeback or AI mutation authority"
    statement = "V1 marketplace adapters expose zero external writeback capabilities, and AI insights hold zero authoritative state mutation authority."
    scope = [ref.component("sales"), ref.component("ai_insights"), ref.component("intelligence")]
}

ael.Decision("adr_001_modular_monolith") {
    title = "ADR-001 Modular monolith"
    statement = "Run one deployable modular monolith with six strongly bounded business modules and forbid cross-module infrastructure or repository imports."
    rationale = "Preserves single-database ACID consistency across Sales, Inventory, Payments, and Refunds while maintaining explicit module ownership."
    rejected_alternatives = {
        unstructured_layered_monolith = "Erodes domain ownership and couples persistence across business capabilities."
        microservices_for_v1 = "Introduces distributed transaction complexity across tightly coupled inventory and payment invariants."
    }
    governs = [
        ref.component("organization"),
        ref.component("catalog"),
        ref.component("inventory"),
        ref.component("sales"),
        ref.component("intelligence"),
        ref.component("ai_insights"),
    ]
}

ael.Decision("adr_003_inward_module_layers") {
    title = "ADR-003 Inward module dependency direction"
    statement = "Dependencies flow inward from external adapters to application use cases to domain models; domain cannot import application or infrastructure, and application cannot import persistence infrastructure."
    rationale = "Keeps domain and application logic pure, testable, and isolated from Drizzle, PostgreSQL driver errors, and Next.js transport details."
    rejected_alternatives = {
        direct_db_in_application = "Leaks PostgreSQL driver assumptions into application commands and prevents clean adapter substitution."
    }
    governs = [
        ref.component("shared"),
        ref.component("organization"),
        ref.component("catalog"),
        ref.component("inventory"),
        ref.component("sales"),
        ref.component("app"),
    ]
}

ael.Decision("adr_009_reservation_shipment_semantics") {
    title = "ADR-009 Inventory reservation and shipment semantics"
    statement = "Orders reserve stock without reducing on_hand; fulfillment consumes reservations and reduces on_hand in one authoritative transaction."
    rationale = "Keeps physical on_hand aligned with warehouse reality while preventing overselling through derived available quantity."
    governs = [ref.component("inventory"), ref.component("sales")]
}

ael.Decision("adr_010_channel_pricing_and_discounts") {
    title = "ADR-010 Channel pricing, virtual bundles, and manual discounts"
    statement = "Physical store resolves server-side Retail or Technician prices with Owner/Manager-only fixed-PHP per-unit manual discounts; wholesale snapshots explicitly negotiated per-unit PHP prices."
    rationale = "Prevents client-side price tampering, preserves immutable historical order snapshots, and separates channel pricing policies."
    governs = [ref.component("catalog"), ref.component("sales")]
}

ael.Component("shared") {
    title = "Shared kernel"
    statement = "Cross-cutting value types, runtime configuration, and shared database connection/transaction adapters."
    preserves = [ref.invariant("exact_php_money")]
    forbids = [
        ael.Forbid(ref.component("organization")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "Shared components cannot depend on business modules."
        },
        ael.Forbid(ref.component("catalog")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "Shared components cannot depend on business modules."
        },
        ael.Forbid(ref.component("inventory")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "Shared components cannot depend on business modules."
        },
        ael.Forbid(ref.component("sales")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "Shared components cannot depend on business modules."
        },
        ael.Forbid(ref.component("intelligence")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "Shared components cannot depend on business modules."
        },
        ael.Forbid(ref.component("ai_insights")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "Shared components cannot depend on business modules."
        },
        ael.Forbid(ref.component("app")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "Shared components cannot depend on presentation."
        },
    ]
}

ael.Component("organization") {
    title = "Organization module"
    statement = "Owns businesses, locations, memberships, verified execution context resolution, and centralized role-to-capability authorization."
    preserves = [ref.invariant("tenant_and_capability_isolation")]
    forbids = [
        ael.Forbid(ref.component("catalog")) {
            per = [ref.decision("adr_001_modular_monolith")]
            reason = "Enforce acyclic module DAG: organization cannot depend on catalog."
        },
        ael.Forbid(ref.component("inventory")) {
            per = [ref.decision("adr_001_modular_monolith")]
            reason = "Enforce acyclic module DAG: organization cannot depend on inventory."
        },
        ael.Forbid(ref.component("sales")) {
            per = [ref.decision("adr_001_modular_monolith")]
            reason = "Enforce acyclic module DAG: organization cannot depend on sales."
        },
    ]
}

ael.Component("catalog") {
    title = "Catalog module"
    statement = "Owns products, SKUs, Retail and Technician price history, virtual bundles, derived bundle availability, and product media storage."
    preserves = [ref.invariant("tenant_and_capability_isolation")]
    forbids = [
        ael.Forbid(ref.component("inventory")) {
            per = [ref.decision("adr_001_modular_monolith")]
            reason = "Enforce acyclic module DAG: catalog cannot depend on inventory."
        },
        ael.Forbid(ref.component("sales")) {
            per = [ref.decision("adr_001_modular_monolith")]
            reason = "Enforce acyclic module DAG: catalog cannot depend on sales."
        },
    ]
}

ael.Component("inventory") {
    title = "Inventory module"
    statement = "Owns physical inventory positions, stock reservations, immutable stock movements, and returned-item restocking."
    forbids = [
        ael.Forbid(ref.component("sales")) {
            per = [ref.decision("adr_001_modular_monolith")]
            reason = "Enforce acyclic module DAG: inventory cannot depend on sales."
        },
    ]
    preserves = [
        ref.invariant("stock_conservation"),
        ref.invariant("wholesale_fulfillment_lifecycle"),
        ref.invariant("return_historical_bundle_immutability"),
        ref.invariant("idempotent_outbox_atomicity"),
        ref.invariant("tenant_and_capability_isolation"),
    ]
}

ael.Component("sales") {
    title = "Sales module"
    statement = "Owns physical POS checkout, wholesale order lifecycle, payment collection, returns, refund approval, and V1 read-only marketplace adapters."
    preserves = [
        ref.invariant("exact_php_money"),
        ref.invariant("wholesale_fulfillment_lifecycle"),
        ref.invariant("return_historical_bundle_immutability"),
        ref.invariant("refund_capacity_and_parent_lock"),
        ref.invariant("idempotent_outbox_atomicity"),
        ref.invariant("tenant_and_capability_isolation"),
        ref.invariant("no_marketplace_writeback"),
    ]
}

ael.Component("intelligence") {
    title = "Intelligence module (Sprint 5 placeholder)"
    statement = "Reserved Tier-2 analytics and derived operational intelligence module."
    preserves = [ref.invariant("no_marketplace_writeback")]
    forbids = [
        ael.Forbid(ref.component("shared_database")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "Placeholder module may not depend on shared database adapters directly."
        },
        ael.Forbid(ref.component("shared_postgres_error")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "Placeholder module may not depend on PostgreSQL error helpers."
        },
        ael.Forbid(ref.component("app")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "Business modules cannot depend on presentation."
        },
    ]
}

ael.Component("ai_insights") {
    title = "AI insights module (Sprint 6 placeholder)"
    statement = "Reserved Tier-3 read-only AI explanations module with zero authoritative state mutation authority."
    preserves = [ref.invariant("no_marketplace_writeback")]
    forbids = [
        ael.Forbid(ref.component("shared_database")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "AI insights may not access authoritative database infrastructure directly."
        },
        ael.Forbid(ref.component("shared_postgres_error")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "AI insights may not depend on PostgreSQL error helpers."
        },
        ael.Forbid(ref.component("organization_infrastructure")) {
            per = [ref.decision("adr_001_modular_monolith")]
            reason = "AI insights cannot import module persistence infrastructure."
        },
        ael.Forbid(ref.component("catalog_infrastructure")) {
            per = [ref.decision("adr_001_modular_monolith")]
            reason = "AI insights cannot import module persistence infrastructure."
        },
        ael.Forbid(ref.component("inventory_infrastructure")) {
            per = [ref.decision("adr_001_modular_monolith")]
            reason = "AI insights cannot import module persistence infrastructure."
        },
        ael.Forbid(ref.component("sales_infrastructure")) {
            per = [ref.decision("adr_001_modular_monolith")]
            reason = "AI insights cannot import module persistence infrastructure."
        },
        ael.Forbid(ref.component("app")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "AI insights cannot depend on presentation."
        },
    ]
}

ael.Component("app") {
    title = "Next.js presentation and server entry"
    statement = "Presentation workspaces, server actions, and server query adapters routing all reads and writes through module public entries."
    preserves = [ref.invariant("tenant_and_capability_isolation")]
    forbids = [
        ael.Forbid(ref.component("shared_database")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "Presentation and server entry adapters must not import shared database infrastructure directly."
        },
        ael.Forbid(ref.component("shared_postgres_error")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "Presentation and server entry adapters must not import shared PostgreSQL helpers directly."
        },
    ]
}

ael.Component("edge_functions") {
    title = "Supabase edge functions"
    statement = "Isolated Supabase edge function entry points."
}

impl.Bind(ref.component("intelligence")) {
    owns = [impl.glob("src/modules/intelligence/**")]
}

impl.Bind(ref.component("ai_insights")) {
    owns = [impl.glob("src/modules/ai-insights/**")]
}

impl.Bind(ref.invariant("stock_conservation")) {
    verified_by = [
        impl.file("tests/unit/inventory-position.test.ts"),
        impl.file("tests/unit/domain-invariants.pbt.test.ts"),
        impl.file("tests/integration/inventory-concurrency.integration.test.ts"),
        impl.file("tests/integration/return-security.integration.test.ts"),
    ]
}

impl.Bind(ref.invariant("exact_php_money")) {
    verified_by = [
        impl.file("tests/unit/money.test.ts"),
        impl.file("tests/unit/domain-invariants.pbt.test.ts"),
        impl.file("tests/unit/sales-domain.test.ts"),
        impl.file("tests/integration/complete-physical-sale.integration.test.ts"),
    ]
}

impl.Bind(ref.invariant("wholesale_fulfillment_lifecycle")) {
    verified_by = [
        impl.file("tests/unit/wholesale-workflow.test.ts"),
        impl.file("tests/integration/wholesale-workflow.integration.test.ts"),
    ]
}

impl.Bind(ref.invariant("return_historical_bundle_immutability")) {
    verified_by = [
        impl.file("tests/unit/returns-domain.test.ts"),
        impl.file("tests/unit/restock-returned.test.ts"),
        impl.file("tests/integration/returns-refunds.integration.test.ts"),
    ]
}

impl.Bind(ref.invariant("refund_capacity_and_parent_lock")) {
    verified_by = [
        impl.file("tests/unit/returns-domain.test.ts"),
        impl.file("tests/integration/returns-refunds.integration.test.ts"),
        impl.file("tests/integration/return-security.integration.test.ts"),
        impl.file("specs/quint/order_refund_lock.qnt"),
    ]
}

impl.Bind(ref.invariant("tenant_and_capability_isolation")) {
    verified_by = [
        impl.file("tests/unit/organization-authorization.test.ts"),
        impl.file("tests/integration/organization-rls.integration.test.ts"),
        impl.file("tests/integration/return-security.integration.test.ts"),
    ]
}

impl.Bind(ref.invariant("idempotent_outbox_atomicity")) {
    verified_by = [
        impl.file("tests/integration/receive-stock.integration.test.ts"),
        impl.file("tests/integration/complete-physical-sale.integration.test.ts"),
        impl.file("tests/integration/returns-refunds.integration.test.ts"),
    ]
}

impl.Bind(ref.invariant("no_marketplace_writeback")) {
    verified_by = [
        impl.file("tests/architecture/architecture.test.ts"),
    ]
}
