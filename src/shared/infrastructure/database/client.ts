import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres, { type Sql } from "postgres";

import * as schema from "./schema";

export const LOCAL_DATABASE_URL = "postgresql://postgres:postgres@127.0.0.1:54322/postgres";
export type AppDatabase = PostgresJsDatabase<typeof schema>;

export interface DatabaseConnection {
  readonly sql: Sql;
  readonly db: AppDatabase;
  close(): Promise<void>;
}

export interface DatabaseConnectionOptions {
  readonly max?: number;
}

export function createDatabaseConnection(
  connectionString = process.env.DATABASE_URL ?? LOCAL_DATABASE_URL,
  options: DatabaseConnectionOptions = {},
): DatabaseConnection {
  const sql = postgres(connectionString, { max: options.max ?? 5, connect_timeout: 5 });
  const db = drizzle(sql, { schema });

  return {
    sql,
    db,
    close: () => sql.end({ timeout: 5 }),
  };
}

/**
 * Creates the request/runtime connection from the externally provisioned
 * application URL and rejects owner, superuser, bypass-RLS, or implicitly
 * inheriting login roles. The URL is never included in an error.
 */
export async function createVerifiedRuntimeDatabaseConnection(
  connectionString = process.env.APP_DATABASE_URL,
  options: DatabaseConnectionOptions = {},
): Promise<DatabaseConnection> {
  if (!connectionString?.trim()) throw new Error("APP_DATABASE_URL is required for runtime database access");

  const connection = createDatabaseConnection(connectionString, options);
  try {
    const roles = await connection.sql`
      select rolname, rolsuper, rolcreatedb, rolcreaterole, rolinherit,
             rolreplication, rolbypassrls, rolcanlogin
      from pg_roles
      where rolname = current_user
    `;
    const role = roles[0];
    if (
      !role ||
      role.rolname === "postgres" ||
      role.rolname === "inventory_app" ||
      role.rolsuper ||
      role.rolcreatedb ||
      role.rolcreaterole ||
      role.rolinherit ||
      role.rolreplication ||
      role.rolbypassrls ||
      !role.rolcanlogin
    ) {
      throw new Error("APP_DATABASE_URL must use a non-owner, non-bypass, NOINHERIT login role");
    }

    const directPrivileges = await connection.sql`
      select
        bool_or(has_table_privilege(current_user, format('public.%s', table_name), 'SELECT')) as can_select,
        bool_or(has_table_privilege(current_user, format('public.%s', table_name), 'INSERT')) as can_insert,
        bool_or(has_table_privilege(current_user, format('public.%s', table_name), 'UPDATE')) as can_update,
        bool_or(has_table_privilege(current_user, format('public.%s', table_name), 'DELETE')) as can_delete,
        bool_or(has_table_privilege(current_user, format('public.%s', table_name), 'TRUNCATE')) as can_truncate,
        bool_or(has_table_privilege(current_user, format('public.%s', table_name), 'REFERENCES')) as can_references,
        bool_or(has_table_privilege(current_user, format('public.%s', table_name), 'TRIGGER')) as can_trigger,
        bool_or(has_table_privilege(current_user, format('public.%s', table_name), 'MAINTAIN')) as can_maintain,
        bool_or(has_any_column_privilege(current_user, format('public.%s', table_name), 'SELECT')) as can_select_column,
        bool_or(has_any_column_privilege(current_user, format('public.%s', table_name), 'INSERT')) as can_insert_column,
        bool_or(has_any_column_privilege(current_user, format('public.%s', table_name), 'UPDATE')) as can_update_column,
        bool_or(has_any_column_privilege(current_user, format('public.%s', table_name), 'REFERENCES')) as can_reference_column
      from (values
        ('platform_health'),
        ('businesses'),
        ('locations'),
        ('business_memberships'),
        ('products'),
        ('bundles'),
        ('bundle_components'),
        ('product_images'),
        ('catalog_price_history'),
        ('orders'),
        ('order_items'),
        ('payments')
      ) as application_tables(table_name)
    `;
    if (hasDirectApplicationPrivileges(directPrivileges[0])) {
      throw new Error("APP_DATABASE_URL runtime login must not have direct application-table privileges");
    }

    const memberships = await connection.sql`
      select granted_role.rolname, membership.admin_option,
             membership.inherit_option, membership.set_option
      from pg_auth_members membership
      join pg_roles member_role on member_role.oid = membership.member
      join pg_roles granted_role on granted_role.oid = membership.roleid
      where member_role.rolname = current_user
    `;
    if (
      memberships.length !== 1 ||
      memberships[0]?.rolname !== "inventory_app" ||
      memberships[0]?.admin_option ||
      memberships[0]?.inherit_option ||
      !memberships[0]?.set_option
    ) {
      throw new Error("APP_DATABASE_URL runtime login must have only SET-only inventory_app membership");
    }

    const unsafeDependencies = await connection.sql`
      select
        exists (
        select 1
        from pg_shdepend dependency
        join pg_roles owner_role on owner_role.oid = dependency.refobjid
        where dependency.refclassid = 'pg_authid'::regclass
          and dependency.deptype = 'o'
          and owner_role.rolname = current_user
        ) as owns_database_object,
        exists (
          select 1
          from pg_shdepend dependency
          join pg_roles grantee_role on grantee_role.oid = dependency.refobjid
          where dependency.refclassid = 'pg_authid'::regclass
            and dependency.deptype = 'a'
            and grantee_role.rolname = current_user
            and not (
              dependency.dbid = 0
              and dependency.classid = 'pg_database'::regclass
              and dependency.objid = (select oid from pg_database where datname = current_database())
            )
        ) as has_non_connect_acl,
        exists (
          select 1
          from pg_database database_info
          cross join lateral aclexplode(database_info.datacl) privilege
          where database_info.datname = current_database()
            and privilege.grantee = (select oid from pg_roles where rolname = current_user)
            and privilege.privilege_type <> 'CONNECT'
        ) as has_unsafe_database_acl
    `;
    if (hasUnsafeRuntimeDependencies(unsafeDependencies[0])) {
      throw new Error("APP_DATABASE_URL runtime login must not own objects or hold non-CONNECT database privileges");
    }

    await connection.sql.begin(async (transaction) => {
      await transaction.unsafe("set local role inventory_app");
    });
    return connection;
  } catch (error) {
    await connection.close();
    if (error instanceof Error && error.message.startsWith("APP_DATABASE_URL must use")) throw error;
    throw new Error("APP_DATABASE_URL runtime role validation failed", { cause: error });
  }
}

type DirectPrivilegeRow = Record<string, boolean | null>;

function hasDirectApplicationPrivileges(direct: DirectPrivilegeRow | undefined): boolean {
  return Boolean(direct && Object.values(direct).some(Boolean));
}

interface UnsafeDependencyRow {
  readonly owns_database_object?: boolean;
  readonly has_non_connect_acl?: boolean;
  readonly has_unsafe_database_acl?: boolean;
}

function hasUnsafeRuntimeDependencies(dependency: UnsafeDependencyRow | undefined): boolean {
  return Boolean(
    dependency?.owns_database_object
    || dependency?.has_non_connect_acl
    || dependency?.has_unsafe_database_acl,
  );
}
