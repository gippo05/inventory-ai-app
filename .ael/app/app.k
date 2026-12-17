import ael.ref as ref
import ael.impl as impl
import packs.security as security

security.Bind(ref.component("app")) {
    privilege = "untrusted"
}

impl.Bind(ref.component("app")) {
    owns = [impl.glob("src/app/**")]
    verified_by = [
        impl.file("tests/unit/pos-actions.test.ts"),
        impl.file("tests/unit/orders-presentation.test.ts"),
        impl.file("tests/unit/catalog-presentation.test.ts"),
        impl.file("tests/e2e/health.spec.ts"),
    ]
}

impl.Bind(ref.component("edge_functions")) {
    owns = [impl.glob("supabase/functions/**")]
}
