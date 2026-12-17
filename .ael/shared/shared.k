import ael
import ael.ref as ref
import ael.impl as impl

ael.Component("shared_primitives") {
    parent = ref.component("shared")
    title = "Shared value primitives"
    statement = "Pure cross-cutting value types including exact Money, branded identifiers, clocks, Result, and transaction interfaces."
    preserves = [ref.invariant("exact_php_money")]
    forbids = [
        ael.Forbid(ref.component("shared_database")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "Shared value primitives must stay free of database infrastructure."
        },
        ael.Forbid(ref.component("shared_postgres_error")) {
            per = [ref.decision("adr_003_inward_module_layers")]
            reason = "Shared value primitives must stay free of PostgreSQL SQLSTATE helpers."
        },
    ]
}

ael.Component("shared_config") {
    parent = ref.component("shared")
    title = "Shared environment configuration"
    statement = "Validated environment variable readers for server and database settings."
}

ael.Component("shared_database") {
    parent = ref.component("shared")
    title = "Shared database infrastructure"
    statement = "PostgreSQL connection verification, Drizzle schema root, and Drizzle transaction manager."
}

ael.Component("shared_postgres_error") {
    parent = ref.component("shared")
    title = "Shared PostgreSQL SQLSTATE helper (Phase 2 remediation target)"
    statement = "Deprecated SQLSTATE error-code recognizer currently imported by 11 inventory and sales command files; targeted for inversion into TransactionManager in Phase 2."
}

impl.Bind(ref.component("shared_primitives")) {
    owns = [impl.glob("src/shared/primitives/**")]
    code = [impl.symbol("Money"), impl.symbol("parseDecimalMoney")]
    verified_by = [impl.file("tests/unit/money.test.ts"), impl.file("tests/unit/result.test.ts")]
}

impl.Bind(ref.component("shared_config")) {
    owns = [impl.glob("src/shared/config/**")]
    verified_by = [impl.file("tests/unit/env.test.ts")]
}

impl.Bind(ref.component("shared_database")) {
    owns = [
        impl.glob("src/shared/infrastructure/database/client.ts"),
        impl.glob("src/shared/infrastructure/database/schema.ts"),
        impl.glob("src/shared/infrastructure/database/transaction-manager.ts"),
    ]
    code = [impl.symbol("DrizzleTransactionManager")]
    verified_by = [impl.file("tests/integration/database.integration.test.ts")]
}

impl.Bind(ref.component("shared_postgres_error")) {
    owns = [impl.glob("src/shared/infrastructure/database/postgres-error.ts")]
    code = [impl.symbol("isPostgresError")]
}
